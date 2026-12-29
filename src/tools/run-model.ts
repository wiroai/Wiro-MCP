import crypto from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  TaskPollingError,
  TaskWaitTimeoutError,
  type WiroClient,
} from '../client.js';
import type { Task } from '../types.js';
import {
  controlsErrorItems,
  errorItemsMeta,
  errorText,
  isOutcomeUnknown,
  MODEL_ACCESS_CODE,
  modelAccessNote,
  SPEND_LIMIT_CODE,
  spendLimitNote,
  type RefusalNoteOptions,
  type WiroErrorItem,
} from '../utils/api.js';
import {
  formatTaskPending,
  formatTaskResult,
  formatTaskSubmitted,
  taskStatusText,
} from '../utils/format.js';
import { keyAccessRefusal } from '../utils/key-access.js';
import { PII_LEVELS, piiProtectionNote, RUN_PII_DESCRIPTION, type PiiLevel } from '../utils/pii.js';
import { MAX_WAIT_SECONDS, type ToolCallContext } from '../utils/poll.js';
import { resultRetention } from '../utils/retention.js';
import {
  runKey,
  runLedger,
  submittedTask,
  type RunLedger,
  type RunOutcome,
  type RunRecord,
  type RunReuseTiming,
  type RunSubmission,
} from '../utils/run-ledger.js';
import {
  createTaskContent,
  getTaskState,
  toPendingTaskResult,
  toStructuredTaskResult,
  type StructuredTaskResult,
  type TaskContentBlock,
} from '../utils/structured.js';
import { strictInput, TASK_RETENTION_WORDS, TASK_STATUS_WORDS, taskResultOutputSchema } from './schemas.js';

/** How long run_model waits, and when an identical call continues an earlier run. */
export interface RunModelTiming extends RunReuseTiming {
  /** The longest one call may wait, counted from its start, the run request included. */
  maxWaitMs: number;
}

/**
 * A call waits as long as `timeout_seconds` asks, up to an hour, counted from
 * its start with the run request included. Some clients drop a tool call
 * sooner, Zed at 60 seconds without telling the server, and the agent then
 * repeats the call. So an identical call (same API key, model and parameters)
 * continues the earlier call's task instead of starting a new one when it comes
 * within 10 minutes of that call ending without its answer reaching the client
 * (cancelled, connection lost, or no task confirmed yet), or while that call is
 * still waiting and at least 10 seconds after it started. Wiro applies the same
 * rule to the run request's key, so this holds whichever server process or host
 * the repeat reaches.
 */
export const RUN_MODEL_TIMING: Readonly<RunModelTiming> = Object.freeze({
  maxWaitMs: MAX_WAIT_SECONDS * 1000,
  retryAfterMs: 10_000,
  unansweredWindowMs: 10 * 60_000,
});

interface ToolResult {
  [key: string]: unknown;
  content: TaskContentBlock[];
  structuredContent?: StructuredTaskResult;
  isError?: boolean;
}

const TIMED_OUT = Symbol('timed out');

/** How long a call waits for Wiro to end a failed run's record before it starts the replacement. */
const RELEASE_WAIT_MS = 5_000;

/**
 * Tells Wiro how the last call serving a keyed run ended, so its record ends or
 * stays for a repeat. Best effort: the record also runs out on its own.
 */
async function releaseShared(
  client: WiroClient,
  key: string | undefined,
  record: RunRecord,
  outcome: RunOutcome | undefined,
): Promise<void> {
  const taskid = submittedTask(record.settled)?.taskid;
  if (!key || !outcome || !taskid || typeof client.releaseRun !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      client.releaseRun(key, taskid, outcome),
      new Promise(resolve => {
        timer = setTimeout(resolve, RELEASE_WAIT_MS);
      }),
    ]);
  } catch {
    // Wiro's record runs out by itself; a lost release never fails a call.
  } finally {
    clearTimeout(timer);
  }
}

function abortError(): Error {
  const error = new Error('Task wait aborted by client');
  error.name = 'AbortError';
  return error;
}

/** The run request's answer, or TIMED_OUT once the deadline passes first. */
function settleBy(
  submission: Promise<RunSubmission>,
  deadline: number,
  signal: AbortSignal,
): Promise<RunSubmission | typeof TIMED_OUT> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      finish();
      reject(abortError());
    };
    const timer = setTimeout(() => {
      finish();
      resolve(TIMED_OUT);
    }, Math.max(0, deadline - Date.now()));
    signal.addEventListener('abort', onAbort, { once: true });
    void submission.then(settled => {
      finish();
      resolve(settled);
    });
  });
}

/** A tool error; items, Wiro's own error items of a refusal by the workspace's controls, go in its _meta. */
function errorResult(text: string, items?: WiroErrorItem[]): ToolResult {
  return { content: [{ type: 'text', text: `## Error\n\n${text}` }], isError: true, ...(items ? { _meta: errorItemsMeta(items) } : {}) };
}

/** What a call answers when Wiro created no task it can follow. */
function runFailure(settled: RunSubmission, model: string, project: string, notes: RefusalNoteOptions): ToolResult {
  if (settled.ok && !settled.result.result && settled.result.runkeybusy) {
    return errorResult('An identical run_model call is still starting its task on Wiro, so this call started nothing '
      + 'and nothing was charged for it. Do not run the model again now: in a minute, call list_tasks with model '
      + `"${project}" and look for a task of ${model} that started in the last few minutes, then follow it with wait_for_task.`);
  }
  if (!settled.ok) {
    const { error } = settled;
    // The request was sent, and no clear answer says whether Wiro created a task.
    if (isOutcomeUnknown(error)) {
      return errorResult(`The run request was sent but no clear answer came back (${errorText(error)}). `
        + 'The task may have started and may be charged. Before running it again, call list_tasks with model '
        + `"${project}" and look for a task of ${model} that is queued or running, or that started in the last few minutes.`);
    }
    return errorResult(error instanceof Error ? error.message : String(error));
  }

  const runResult = settled.result;
  if (!runResult.result) {
    const errors = runResult.errors?.map(e => e.message).join(', ') || 'Unknown error';
    // Wiro sends each error's code too; the declared type names only the message.
    const codes = runResult.errors?.map(e => String((e as { code?: unknown }).code)) ?? [];
    const note = codes.includes(String(MODEL_ACCESS_CODE))
      ? ` ${modelAccessNote(notes)}`
      : codes.includes(String(SPEND_LIMIT_CODE)) ? ` ${spendLimitNote(errors, notes)}` : '';
    return errorResult(`Failed to run model: ${errors}${note}`, controlsErrorItems(runResult.errors));
  }
  // Wiro created the task, so it runs and can be charged; only this call
  // cannot follow it.
  const taskid = runResult.taskid ? String(runResult.taskid) : '';
  return errorResult(taskid
    ? `The task was created (task ID ${taskid}), but its task token did not come back, so this call cannot wait for it. `
      + `Do not run the model again: read the task with get_task and taskid "${taskid}", or find it with list_tasks.`
    : 'The task was created, but its task ID and token did not come back, so this call cannot wait for it. '
      + `Do not run the model again: find the task with list_tasks with model "${project}", then read it with get_task.`);
}

/** What a call answers when Wiro has not confirmed the run before the deadline. */
function notConfirmed(model: string, project: string, sentSecondsAgo: number): ToolResult {
  return errorResult(`Wiro had not confirmed the run request ${sentSecondsAgo} seconds after it was sent, when this call's `
    + 'wait ended. The task may still start and may be charged. '
    + `Do not run the model again now: in a minute, call list_tasks with model "${project}" and look for a task of `
    + `${model} that started in the last few minutes, then follow it with wait_for_task.`);
}

function ageText(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.round(seconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/** Marks a result as the task of an earlier identical call. */
/** The result with a closing note on its first text, such as what PII Protection did. */
function withClosingNote(result: ToolResult, note: string): ToolResult {
  const [first, ...rest] = result.content;
  const content: TaskContentBlock[] = first?.type === 'text'
    ? [{ ...first, text: `${first.text}\n\n${note}` }, ...rest]
    : [...result.content, { type: 'text', text: note }];
  return { ...result, content };
}

function withReuseNote(result: ToolResult, ageMs: number): ToolResult {
  const note = `This call continued the task of an identical run_model call made ${ageText(ageMs)} ago, whose answer `
    + 'did not reach you, instead of starting and billing a new task. If the user wants a separate second run, '
    + 'change a parameter such as the seed.';
  const [first, ...rest] = result.content;
  const content: TaskContentBlock[] = first?.type === 'text'
    ? [{ ...first, text: `${note}\n\n${first.text}` }, ...rest]
    : [{ type: 'text', text: note }, ...result.content];
  return {
    ...result,
    content,
    ...(result.structuredContent ? { structuredContent: { ...result.structuredContent, reused: true } } : {}),
  };
}

type Followed =
  | { kind: 'done'; task: Task }
  | { kind: 'missing' }
  | { kind: 'waiting'; lastTask?: Task; reason?: string; timedOut: boolean }
  // The project's Key Access refused the status read: the task runs, but this connection cannot follow it.
  | { kind: 'unreadable'; lastTask?: Task; sentence: string };

/** Polls the task until it ends or the deadline passes. */
async function followTask(
  client: WiroClient,
  tasktoken: string,
  deadline: number,
  startedAt: number,
  extra: ToolCallContext,
): Promise<Followed> {
  const remainingMs = deadline - Date.now();
  if (remainingMs <= 0) return { kind: 'waiting', timedOut: true };
  try {
    const detail = await client.waitForTask(tasktoken, remainingMs, {
      signal: extra.signal,
      onPoll: async task => {
        const progressToken = extra._meta?.progressToken;
        if (progressToken === undefined) return;
        try {
          await extra.sendNotification({
            method: 'notifications/progress',
            params: {
              progressToken,
              progress: (Date.now() - startedAt) / 1000,
              message: `Task status: ${taskStatusText(task)}`,
            },
          });
        } catch {
          // Progress is best-effort and must never interrupt task polling.
        }
      },
    });
    const task = detail.tasklist?.[0];
    return task ? { kind: 'done', task } : { kind: 'missing' };
  } catch (error) {
    const lastDetail = error instanceof TaskWaitTimeoutError || error instanceof TaskPollingError
      ? error.lastDetail
      : undefined;
    const refusal = keyAccessRefusal(error);
    if (refusal) return { kind: 'unreadable', lastTask: lastDetail?.tasklist?.[0], sentence: refusal.sentence };
    const timedOut = error instanceof TaskWaitTimeoutError;
    return {
      kind: 'waiting',
      lastTask: lastDetail?.tasklist?.[0],
      reason: timedOut ? undefined : 'Task submission succeeded, but status monitoring was interrupted.',
      timedOut,
    };
  }
}

function followedResult(
  followed: Followed,
  task: { taskid?: string; tasktoken: string },
  model: string,
  waitedSeconds: number,
  piiLevel?: PiiLevel,
): ToolResult {
  const reference = { taskid: task.taskid, tasktoken: task.tasktoken, model, ...(piiLevel ? { piiLevel } : {}) };
  if (followed.kind === 'done') {
    return {
      content: createTaskContent(formatTaskResult(followed.task), followed.task),
      structuredContent: toStructuredTaskResult(followed.task, reference),
    };
  }
  if (followed.kind === 'missing') {
    const reason = 'The status endpoint returned no task data.';
    return {
      content: [{
        type: 'text',
        text: formatTaskPending({ ...reference, timeoutSeconds: waitedSeconds, reason }),
      }],
      structuredContent: toPendingTaskResult({ ...reference, reason }),
    };
  }
  if (followed.kind === 'unreadable') {
    const structured = followed.lastTask
      ? toStructuredTaskResult(followed.lastTask, reference)
      : toPendingTaskResult({ ...reference, reason: followed.sentence });
    structured.error = followed.sentence;
    // No nextAction: waiting with this connection would be refused the same way.
    delete structured.nextAction;
    return {
      content: [{
        type: 'text',
        text: formatTaskPending({ ...reference, status: followed.lastTask?.status, task: followed.lastTask, reason: followed.sentence, statusUnreadable: true }),
      }],
      structuredContent: structured,
    };
  }
  const { lastTask, reason } = followed;
  const structured = lastTask
    ? toStructuredTaskResult(lastTask, reference)
    : toPendingTaskResult({ ...reference, reason });
  if (reason) structured.error = reason;
  return {
    content: [{
      type: 'text',
      text: formatTaskPending({
        ...reference,
        status: lastTask?.status,
        task: lastTask,
        timeoutSeconds: followed.timedOut ? waitedSeconds : undefined,
        reason,
      }),
    }],
    structuredContent: structured,
  };
}

export function registerRunModel(
  server: McpServer,
  client: WiroClient,
  timing: RunModelTiming = RUN_MODEL_TIMING,
  ledger: RunLedger = runLedger,
  notes: RefusalNoteOptions = {},
): void {
  server.registerTool(
    'run_model',
    {
      title: 'Run a Wiro model',
      description: 'Run any AI model on Wiro. Supports image, video, text, audio, '
        + '3D, and more. Call `get_model_schema` first. Each run costs money: tell the user '
        + 'the expected cost in one line and wait for their yes before calling it. With `wait=true` this '
        + 'performs a bounded wait; when the response contains '
        + '`nextAction.tool = "wait_for_task"`, call that tool with the exact '
        + 'arguments returned. Do not resubmit the original request. A completed '
        + 'tool-call turn instead returns a `run_model` continuation template; '
        + 'execute its calls, fill its `toolOutputs`, and invoke it once. '
        + 'When the task completes, present every returned media resource in the '
        + `user-facing response instead of reporting only task metadata. ${TASK_STATUS_WORDS} ${TASK_RETENTION_WORDS}`,
      inputSchema: strictInput({
        model: z.string().describe('Model slug in "owner/model" format, e.g. "google/veo3-1", "google/nano-banana-pro"'),
        params: z.record(z.string(), z.unknown()).describe('Model-specific parameters as key-value pairs. Use get_model_schema to discover available parameters. Pass json and json-array parameters as structured JSON values in this same object. File parameters take public URLs, no upload needed: one URL for fileinput, an array of URLs for combinefileinput, and for multifileinput the URLs comma-separated in its matching ...UrlMultiple field. A parameter you leave out gets the default get_model_schema shows for it. A run fills nothing for the ones it marks as samples (file fields, ids that contain "input", the prompt and the LLM chat fields), picks a random seed, and refuses a required parameter that is missing. To continue a chat, send the same session_id with the next prompt, without previousTaskToken. A turn that ended with tool calls is continued with previousTaskToken, toolOutputs rows (call_id and output) and the same session_id, as its nextAction shows.'),
        wait: z.boolean().default(true).describe('If true, poll until completion and return the result. If false, return the task identifiers immediately.'),
        timeout_seconds: z.number().int().min(10).max(MAX_WAIT_SECONDS).default(45).describe(`Maximum seconds to wait when wait=true (up to ${MAX_WAIT_SECONDS}), counted from the start of the call. The 45-second default is safe for clients with a 60-second tool timeout; wait longer, such as 300 seconds for a video, when the client allows longer tool calls. A task that is still running then continues with wait_for_task.`),
        pii_protection: z.enum(PII_LEVELS).optional().describe(RUN_PII_DESCRIPTION),
      }, 'Model parameters go inside `params`.'),
      outputSchema: taskResultOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ model, params, wait, timeout_seconds, pii_protection }, extra) => {
      const startedAt = Date.now();
      // PII Protection goes with the run's parameters, so a run with it and one without are two runs to the ledger.
      const runParams = pii_protection === undefined ? params : { ...params, piiprotection: pii_protection };
      // The slug is checked before anything is sent, so any error the run call
      // throws afterwards came once the request had gone out.
      const [owner, ...rest] = model.split('/');
      const project = rest.join('/');
      if (!owner || !project) {
        return {
          content: [{ type: 'text' as const, text: '## Error\n\nModel must be in "owner/model" format, e.g. "google/veo3-1"' }],
          isError: true,
        };
      }

      // A call the client cancelled before it began sends nothing.
      if (extra.signal.aborted) return errorResult('The call was cancelled before the run request was sent.');

      // Every wait below ends by this deadline, the run request included.
      const deadline = startedAt + Math.min(timeout_seconds * 1000, timing.maxWaitMs);
      const waitedSeconds = (): number => Math.round((Date.now() - startedAt) / 1000);
      // A client without an identity, such as a stand-in in a test, gets a key
      // no other call shares.
      const identity = typeof client.identity === 'string' ? client.identity : undefined;
      // The same key goes to Wiro with the run request, so the run is
      // remembered where every server process reads it.
      const sharedKey = identity ? runKey(identity, model, runParams) : undefined;
      const key = sharedKey ?? `call:${crypto.randomUUID()}`;

      let match = sharedKey ? ledger.find(key, timing, startedAt) : undefined;
      let record: RunRecord | undefined;
      let outcome: RunOutcome = 'failed';
      let replaced = false;
      // A cancel or a closed connection means this call's answer will never
      // arrive, so an identical call right after it continues its task.
      const onAbort = (): void => {
        if (record) ledger.markUnanswered(record);
      };
      extra.signal.addEventListener('abort', onAbort);

      try {
        // Twice at most: a continued run whose request or task failed is
        // replaced by a new run, as if no earlier call had been made.
        for (;;) {
          const reused = match;
          match = undefined;
          record = reused ?? ledger.start(key, () => client.runModel(
            model,
            runParams,
            undefined,
            sharedKey ? { runKey: sharedKey } : undefined,
          ));
          ledger.attach(record);

          // The run request is not tied to this call's signal: once it is sent,
          // Wiro may create the task whether or not this call is still waiting,
          // and the ledger needs its answer for an identical call that follows.
          const settled = record.settled ?? await settleBy(record.submission, deadline, extra.signal);
          if (settled === TIMED_OUT) {
            outcome = 'unanswered';
            return notConfirmed(model, project, Math.round((Date.now() - record.startedAt) / 1000));
          }

          const task = submittedTask(settled);
          if (!task) {
            if (reused && !replaced) {
              replaced = true;
              ledger.release(record, 'failed');
              record = undefined;
              continue;
            }
            outcome = 'failed';
            return runFailure(settled, model, project, notes);
          }

          // Wiro answered with the task of an identical request another server
          // process sent: a repeat that reached this process first.
          const continuedAgeMs = reused
            ? startedAt - reused.startedAt
            : settled.ok && settled.result.runkeyreused === true
              ? Math.max(0, Number(settled.result.runkeyage) || 0) * 1000
              : undefined;
          // What PII Protection did, from Wiro's answer to the run request.
          const piiNote = settled.ok ? piiProtectionNote(settled.result, 'model') : undefined;
          const finish = (answer: ToolResult): ToolResult => {
            const result = piiNote ? withClosingNote(answer, piiNote) : answer;
            return continuedAgeMs === undefined ? result : withReuseNote(result, continuedAgeMs);
          };

          if (!wait) {
            outcome = 'answered';
            // How long the run's content stays, where Wiro's answer to the run request says it.
            const retention = settled.ok ? resultRetention(settled.result, false) : undefined;
            return finish({
              content: [{ type: 'text', text: formatTaskSubmitted(task.taskid ?? '', task.tasktoken, retention) }],
              structuredContent: toPendingTaskResult({ ...task, model, retention, ...(pii_protection ? { piiLevel: pii_protection } : {}) }),
            });
          }

          const followed = await followTask(client, task.tasktoken, deadline, startedAt, extra);
          if (continuedAgeMs !== undefined && !replaced && followed.kind === 'done'
            && ['failed', 'cancelled'].includes(getTaskState(followed.task))) {
            replaced = true;
            // Wiro's record ends first, so the new run request starts a task.
            await releaseShared(client, sharedKey, record, ledger.release(record, 'failed'));
            record = undefined;
            continue;
          }
          outcome = 'answered';
          return finish(followedResult(followed, task, model, waitedSeconds(), pii_protection));
        }
      } catch (error) {
        // Only an abort ends up here; the SDK sends no answer for a cancelled call.
        return errorResult(error instanceof Error ? error.message : String(error));
      } finally {
        extra.signal.removeEventListener('abort', onAbort);
        if (record) {
          const shared = ledger.release(record, extra.signal.aborted ? 'unanswered' : outcome);
          void releaseShared(client, sharedKey, record, shared);
        }
      }
    },
  );
}
