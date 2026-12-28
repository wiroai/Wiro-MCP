import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { formatTaskList } from '../utils/format.js';
import { runRetention } from '../utils/retention.js';
import { toStructuredTaskResult } from '../utils/structured.js';
import { strictInput, TASK_STATUS_WORDS, taskListOutputSchema } from './schemas.js';

export function registerListTasks(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'list_tasks',
    {
      title: 'List Wiro tasks',
      description: 'List recent model tasks in the API key\'s workspace (personal, or the '
        + 'key\'s team), newest first, from every project in it and from wiro.ai, with their '
        + 'status, cost and first outputs. Use it to find work from earlier conversations, then call '
        + '`get_task` with a returned task ID for the complete result. Start times are Unix '
        + 'seconds. The model runs Studio starts are your own tasks, so they are listed too; Studio\'s older '
        + 'runs, which it ran on its own account, are only in list_studio_results. Steps of workflow runs are '
        + 'not listed: list_workflow_runs has those. Called by a deployed agent through its Wiro AI Models '
        + 'connector, it lists only that agent\'s own tasks, and get_task, cancel_task and kill_task answer any '
        + 'other task as not found. A task whose content a Data Retention rule deleted says so in its status: it has '
        + `nothing left to read, and is not run again for that. ${TASK_STATUS_WORDS}`,
      inputSchema: strictInput({
        start: z.number().int().min(0).default(0)
          .describe('Pagination offset (default 0).'),
        limit: z.number().int().min(1).max(100).default(20)
          .describe('Maximum tasks to return (default 20, max 100).'),
        model: z.string().optional()
          .describe('A model or owner name, or part of one, e.g. "flux" or "flux-2-pro". Leave out the "owner/" part.'),
      }),
      outputSchema: taskListOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ start, limit, model }, extra) => {
      try {
        const result = await client.listTasks(
          { start, limit, model },
          extra.signal,
        );
        if (!result.result) {
          const message = result.errors?.map(error => error.message).join(', ')
            || 'Task history request failed.';
          return {
            content: [{ type: 'text' as const, text: `## Error\n\n${message}` }],
            isError: true,
          };
        }

        const tasks = result.tasklist ?? [];
        const total = Number.parseInt(String(result.total ?? '0'), 10) || 0;
        const nextStart = start + tasks.length < total
          ? start + tasks.length
          : null;
        // The newest task that still has a result to read.
        const firstTask = tasks.find(task => runRetention(task).deletedAt === undefined);
        const structuredTasks = tasks.map(task => {
          const structured = toStructuredTaskResult(task);
          return {
            state: structured.state,
            task: structured.task,
            outputs: structured.outputs.slice(0, 3).map(output => {
              const {
                text: _text,
                segments: _segments,
                finishreason: _finishreason,
                ...summary
              } = output;
              return summary;
            }),
          };
        });

        return {
          content: [{
            type: 'text' as const,
            text: formatTaskList(tasks, total, start),
          }],
          structuredContent: {
            tasks: structuredTasks,
            total,
            start,
            limit,
            nextStart,
            ...(firstTask
              ? {
                nextAction: {
                  tool: 'get_task',
                  arguments: { taskid: firstTask.id },
                  reason: 'Fetch the complete result for the newest matching task.',
                },
              }
              : {}),
          },
        };
      } catch (error) {
        return {
          content: [{
            type: 'text' as const,
            text: `## Error\n\n${error instanceof Error ? error.message : String(error)}`,
          }],
          isError: true,
        };
      }
    },
  );
}
