import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  isTaskId,
  isTaskIdTooLarge,
  isTaskNotFound,
  TaskPollingError,
  TaskWaitTimeoutError,
  type WiroClient,
} from '../client.js';
import {
  formatTaskPending,
  formatTaskResult,
  TASK_ID_NOT_NUMERIC,
  TASK_NOT_FOUND,
  taskStatusText,
} from '../utils/format.js';
import { keyAccessRefusal } from '../utils/key-access.js';
import { PII_LEVELS, WAIT_PII_DESCRIPTION } from '../utils/pii.js';
import { MAX_WAIT_SECONDS } from '../utils/poll.js';
import {
  createTaskContent,
  toPendingTaskResult,
  toStructuredTaskResult,
} from '../utils/structured.js';
import { strictInput, TASK_RETENTION_WORDS, TASK_STATUS_WORDS, taskResultOutputSchema } from './schemas.js';

export function registerWaitForTask(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'wait_for_task',
    {
      title: 'Wait for a Wiro task',
      description: 'Wait for an existing Wiro task without submitting a new '
        + 'model run. If it is still running, repeat the exact `nextAction` '
        + 'returned by this tool. Do not resubmit the original request. A '
        + 'completed tool-call turn may return a `run_model` continuation '
        + 'template after its calls have been executed. '
        + 'When it completes, present every returned media resource in the '
        + `user-facing response instead of reporting only task metadata. ${TASK_STATUS_WORDS} ${TASK_RETENTION_WORDS}`,
      inputSchema: strictInput({
        tasktoken: z.string().optional().describe('The task token returned from run_model.'),
        taskid: z.string().optional().describe('The task ID (alternative to tasktoken).'),
        timeout_seconds: z.number().int().min(10).max(MAX_WAIT_SECONDS).default(45)
          .describe(`Maximum seconds to wait (up to ${MAX_WAIT_SECONDS}). The 45-second default is safe for clients with a 60-second tool timeout; wait longer when the client allows longer tool calls.`),
        pii_protection: z.enum(PII_LEVELS).optional().describe(WAIT_PII_DESCRIPTION),
      }),
      outputSchema: taskResultOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ tasktoken, taskid, timeout_seconds, pii_protection }, extra) => {
      const piiLevel = pii_protection ? { piiLevel: pii_protection } : {};
      if (!tasktoken && !taskid) {
        return {
          content: [{
            type: 'text' as const,
            text: '## Error\n\nEither `tasktoken` or `taskid` is required.',
          }],
          isError: true,
        };
      }
      if (taskid && !isTaskId(taskid)) {
        return {
          content: [{ type: 'text' as const, text: `## Error\n\n${TASK_ID_NOT_NUMERIC}` }],
          isError: true,
        };
      }
      if (taskid && isTaskIdTooLarge(taskid)) {
        return {
          content: [{ type: 'text' as const, text: `## Error\n\n${TASK_NOT_FOUND}` }],
          isError: true,
        };
      }

      try {
        const detail = await client.waitForTask(
          { tasktoken, taskid },
          timeout_seconds * 1000,
          {
            signal: extra.signal,
            onPoll: async (task, context) => {
              const progressToken = extra._meta?.progressToken;
              if (progressToken === undefined) return;
              try {
                await extra.sendNotification({
                  method: 'notifications/progress',
                  params: {
                    progressToken,
                    progress: context.elapsedMs / 1000,
                    message: `Task status: ${taskStatusText(task)}`,
                  },
                });
              } catch {
                // Progress is best-effort and must never interrupt task polling.
              }
            },
          },
        );

        const task = detail.tasklist?.[0];
        if (!task) {
          const reason = 'The status endpoint returned no task data.';
          return {
            content: [{
              type: 'text' as const,
              text: formatTaskPending({
                taskid,
                tasktoken,
                timeoutSeconds: timeout_seconds,
                reason,
              }),
            }],
            structuredContent: toPendingTaskResult({
              taskid,
              tasktoken,
              reason,
              ...piiLevel,
            }),
          };
        }

        return {
          content: createTaskContent(formatTaskResult(task), task),
          structuredContent: toStructuredTaskResult(task, {
            taskid,
            tasktoken,
            ...piiLevel,
          }),
        };
      } catch (error) {
        if (error instanceof TaskWaitTimeoutError) {
          const lastTask = error.lastDetail?.tasklist?.[0];
          return {
            content: [{
              type: 'text' as const,
              text: formatTaskPending({
                taskid: taskid || lastTask?.id,
                tasktoken: tasktoken || lastTask?.socketaccesstoken,
                status: lastTask?.status,
                task: lastTask,
                timeoutSeconds: timeout_seconds,
              }),
            }],
            structuredContent: lastTask
              ? toStructuredTaskResult(lastTask, { taskid, tasktoken, ...piiLevel })
              : toPendingTaskResult({
                taskid,
                tasktoken,
                ...piiLevel,
              }),
          };
        }

        if (error instanceof TaskPollingError && isTaskNotFound(error.lastDetail)) {
          return {
            content: [{ type: 'text' as const, text: `## Error\n\n${TASK_NOT_FOUND}` }],
            isError: true,
          };
        }

        const identifier = tasktoken
          ? `**Task Token:** ${tasktoken}`
          : `**Task ID:** ${taskid}`;
        // The project's Key Access refused the status read: a retry gets the same answer, so none is offered.
        const refusal = keyAccessRefusal(error);
        if (refusal) {
          return {
            content: [{ type: 'text' as const, text: `## Task Status Error\n\n${identifier}\n\n${refusal.sentence}` }],
            isError: true,
          };
        }
        return {
          content: [{
            type: 'text' as const,
            text: `## Task Status Error\n\n${identifier}\n\n`
              + `${error instanceof Error ? error.message : String(error)}\n\n`
              + 'The task was not submitted again. Retry `wait_for_task` with the same identifier.',
          }],
          isError: true,
        };
      }
    },
  );
}
