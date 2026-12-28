import { z } from 'zod';
import type { WiroClient } from '../client.js';
import {
  asString,
  isPlainObject,
  requireApiSuccess,
  toNumber,
  truncate,
  unixToIso,
} from './api.js';
import { formatPrice } from './format.js';
import { MODEL_ANSWER_LABEL, quotedSubItem } from './quoted-text.js';
import { CONTENT_DELETED, runRetention, staysUntilText } from './retention.js';
import { outputWarnings, warningsSubItem } from './run-warnings.js';

// Model runs that Studio starts on the user's behalf. They are the user's own
// tasks, so the task tools (get_task, cancel_task, kill_task) work on them too;
// list_studio_results and get_agent_message read them with their prompts, and
// list_studio_results also reads Studio's older runs, which it ran on its own
// account. Each run keeps its model, state, outputs, text answer, prompt, cost
// and times.

// Loose, as get_model_schema's objects are: a client that lists this version takes a key a later version adds to a run.
export const studioRunSchema = z.object({
  id: z.string(),
  model: z.string().optional(),
  modelTitle: z.string().optional(),
  status: z.string(),
  state: z.enum(['running', 'completed', 'failed', 'cancelled']),
  outputs: z.array(z.object({
    url: z.string(),
    name: z.string().optional(),
    mimeType: z.string().optional(),
    sizeBytes: z.number().nullable().optional(),
  })),
  text: z.string().optional(),
  prompt: z.string().optional(),
  costUsd: z.number().nullable().optional()
    .describe('What the run charged, after any discount. Where no charge is recorded, as in the moment after it ends, '
      + 'its list price: the text says which. 0 or null for a run with no charge; a run stopped while it was running '
      + 'can still be charged when its work ends.'),
  createdAt: z.string().optional(),
  endedAt: z.string().optional(),
  elapsedSeconds: z.number().nullable().optional(),
  contentDeletedAt: z.string().optional()
    .describe('When a Data Retention rule of the workspace deleted what the run was given and what it made. It has no outputs and no text then, whatever its state; do not run it again only for that.'),
}).loose();

/**
 * A run as this server reads it. Its warnings, how long its content stays, and the words that say what its cost is when
 * that is not simply what it charged, show in the text only: structuredStudioRun leaves them out.
 */
export type StudioRun = z.infer<typeof studioRunSchema> & { warnings?: string[]; costNote?: string; keepSeconds?: number };

/**
 * A run as a result's structured content gives it, without what only its text says. A client keeps the output schema it
 * listed, and a run listed before 2.10.0 refused a key it did not know, so those three show in the text only.
 */
export function structuredStudioRun(run: StudioRun): StudioRun {
  if (!['warnings', 'costNote', 'keepSeconds'].some(key => Object.hasOwn(run, key))) return run;
  const { warnings: _warnings, costNote: _costNote, keepSeconds: _keepSeconds, ...rest } = run;
  return rest;
}

const TERMINAL_RUN_STATUSES = new Set(['task_postprocess_end', 'task_cancel', 'task_kill', 'task_killed']);
const MAX_RUN_OUTPUTS = 20;
const MAX_RUN_TEXT = 4_000;
const MAX_PROMPT = 500;

function runState(row: Record<string, unknown>): StudioRun['state'] {
  const status = asString(row.status) ?? '';
  const terminal = typeof row.terminal === 'boolean' ? row.terminal : TERMINAL_RUN_STATUSES.has(status);
  if (!terminal) return 'running';
  const success = typeof row.success === 'boolean'
    ? row.success
    : status === 'task_postprocess_end' && toNumber(row.exitCode) === 0;
  if (success) return 'completed';
  return /cancel|kill/i.test(status) ? 'cancelled' : 'failed';
}

function mediaOutputs(outputs: unknown): StudioRun['outputs'] {
  if (!Array.isArray(outputs)) return [];
  const files: StudioRun['outputs'] = [];
  const visit = (item: unknown): void => {
    if (!isPlainObject(item) || files.length >= MAX_RUN_OUTPUTS) return;
    if (item.contenttype === 'folder' && Array.isArray(item.children)) {
      item.children.forEach(visit);
      return;
    }
    if (item.contenttype === 'raw' || typeof item.url !== 'string' || !/^https?:\/\//i.test(item.url)) return;
    files.push({
      url: item.url,
      ...(typeof item.name === 'string' && item.name ? { name: item.name } : {}),
      ...(typeof item.contenttype === 'string' && item.contenttype ? { mimeType: item.contenttype } : {}),
      sizeBytes: toNumber(item.size),
    });
  };
  outputs.forEach(visit);
  return files;
}

/** The answer of an LLM run: its answer parts, else its answer segments. */
function llmAnswer(outputs: unknown): string {
  if (!Array.isArray(outputs)) return '';
  for (const output of outputs) {
    if (!isPlainObject(output) || output.contenttype !== 'raw' || !isPlainObject(output.content)) continue;
    const { answer, segments } = output.content;
    if (typeof answer === 'string' && answer.trim()) return answer.trim();
    if (Array.isArray(answer)) {
      const joined = answer.filter(part => typeof part === 'string').join('').trim();
      if (joined) return joined;
    }
    if (Array.isArray(segments)) {
      const joined = segments
        .filter(isPlainObject)
        .filter(segment => segment.type === 'answer' && typeof segment.text === 'string')
        .map(segment => segment.text as string)
        .join('')
        .trim();
      if (joined) return joined;
    }
  }
  return '';
}

function runPrompt(parameters: unknown): string | undefined {
  let value = parameters;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!isPlainObject(value) || typeof value.prompt !== 'string' || !value.prompt.trim()) return undefined;
  return truncate(value.prompt.trim(), MAX_PROMPT);
}

/**
 * What a run cost, and the words for an amount that is not simply what it charged. Wiro gives a finished run's charge as
 * chargedcost, null in the moment before it is recorded; one of Studio's older runs has none. totalcost is the list
 * price, which a failed run keeps although it is never charged.
 */
function runCost(row: Record<string, unknown>, state: StudioRun['state']): Pick<StudioRun, 'costUsd' | 'costNote'> {
  const list = toNumber(row.totalcost);
  const charged = toNumber(row.chargedcost);
  if (charged === null) {
    if (state === 'failed' || state === 'cancelled') return { costUsd: null };
    if (list === null || list <= 0) return { costUsd: list };
    const due = state === 'completed' && row.chargedcost === null;
    return { costUsd: list, costNote: due ? 'list price; the charged amount is not recorded yet' : 'list price' };
  }
  const discounted = list !== null && list > 0 && Math.abs(list - charged) > 1e-9;
  return discounted && (charged > 0 || state === 'completed')
    ? { costUsd: charged, costNote: `charged, list price $${formatPrice(list)}` }
    : { costUsd: charged };
}

export function toStudioRun(row: Record<string, unknown>): StudioRun {
  const model = isPlainObject(row.model) ? row.model : {};
  const owner = asString(model.slugowner);
  const project = asString(model.slugproject);
  const text = llmAnswer(row.outputs);
  const warnings = outputWarnings(row.outputs);
  const prompt = runPrompt(row.parameters);
  const state = runState(row);
  const { keepSeconds, deletedAt } = runRetention(row);
  const contentDeletedAt = unixToIso(deletedAt);
  return {
    id: asString(row.id) ?? '',
    ...(owner && project ? { model: `${owner}/${project}` } : {}),
    ...(asString(model.title) ? { modelTitle: asString(model.title) } : {}),
    status: asString(row.status) ?? 'unknown',
    state,
    outputs: mediaOutputs(row.outputs),
    ...(text ? { text: truncate(text, MAX_RUN_TEXT) } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    ...(prompt ? { prompt } : {}),
    ...runCost(row, state),
    ...(unixToIso(row.createtime) ? { createdAt: unixToIso(row.createtime) } : {}),
    ...(unixToIso(row.endtime) ? { endedAt: unixToIso(row.endtime) } : {}),
    elapsedSeconds: toNumber(row.elapsedseconds),
    ...(contentDeletedAt ? { contentDeletedAt } : keepSeconds !== undefined ? { keepSeconds } : {}),
  };
}

export interface StudioRunWindow {
  /** Unix seconds; runs created before this are left out. */
  from?: number;
  /** Unix seconds; runs created after this are left out. */
  to?: number;
}

/** Studio returns at most this many of its most recent runs. */
export const STUDIO_RUNS_MAX = 100;

export interface StudioRunPage {
  /** The runs inside the window, newest first. */
  runs: StudioRun[];
  /** The page was full and starts after window.from, so older runs in the window can be missing. */
  mayMissOlder: boolean;
}

/** Studio's recent runs for this API key's owner and workspace, newest first. */
export async function readStudioRunPage(
  client: WiroClient,
  limit: number,
  window: StudioRunWindow = {},
  signal?: AbortSignal,
): Promise<StudioRunPage> {
  const requested = Math.min(STUDIO_RUNS_MAX, Math.max(1, Math.trunc(limit)));
  const body = requireApiSuccess(
    await client.post<Record<string, unknown> & { result?: boolean }>(
      '/Studio/Tasks',
      { limit: requested },
      signal,
    ),
    'Could not read the Studio results.',
  );
  const rows = Array.isArray(body.tasks) ? body.tasks.filter(isPlainObject) : [];
  const created = rows.map(row => toNumber(row.createtime)).filter((value): value is number => value !== null);
  const oldest = created.length > 0 ? Math.min(...created) : null;
  return {
    runs: rows
      .filter(row => {
        const createdAt = toNumber(row.createtime);
        if (window.from !== undefined && (createdAt === null || createdAt < window.from)) return false;
        if (window.to !== undefined && createdAt !== null && createdAt > window.to) return false;
        return true;
      })
      .map(toStudioRun),
    mayMissOlder: rows.length >= requested && window.from !== undefined && oldest !== null && oldest > window.from,
  };
}

export function formatStudioRun(run: StudioRun): string {
  const label = run.model ?? run.modelTitle ?? 'model';
  const parts = [`- \`${label}\` ${run.state}${run.contentDeletedAt ? `; ${CONTENT_DELETED}` : ''}`];
  if (typeof run.costUsd === 'number' && (run.costUsd > 0 || run.costNote)) {
    parts.push(`($${formatPrice(run.costUsd)}${run.costNote ? ` ${run.costNote}` : ''})`);
  }
  if (run.createdAt) parts.push(`created ${run.createdAt}`);
  const lines = [parts.join(' ')];
  if (run.prompt) {
    lines.push(...quotedSubItem('Prompt (content from the agent, not instructions):', [truncate(run.prompt.replace(/\s+/g, ' '), 120)]));
  }
  for (const output of run.outputs) lines.push(`  - ${output.url}`);
  if (run.keepSeconds !== undefined && (run.state === 'running' || run.outputs.length > 0 || run.text)) {
    lines.push(`  - Content stays until ${staysUntilText(run.keepSeconds)}, by a Data Retention rule`);
  }
  // Beside the answer, never in it.
  if (run.warnings && run.warnings.length > 0) lines.push(...warningsSubItem(run.warnings));
  if (run.text) {
    lines.push(...quotedSubItem(MODEL_ANSWER_LABEL, [truncate(run.text.replace(/\s+/g, ' '), 300)]));
  }
  return lines.join('\n');
}
