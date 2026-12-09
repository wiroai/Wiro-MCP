import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import {
  errorResult,
  errorText,
  hasErrorCode,
  isOutcomeUnknown,
  MODEL_ACCESS_CODE,
  modelAccessNote,
  requireApiSuccess,
  SPEND_LIMIT_CODE,
  spendLimitNote,
  type ApiEnvelope,
  type RefusalNoteOptions,
} from '../utils/api.js';
import { keyAccessRefusal } from '../utils/key-access.js';
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from '../utils/poll.js';
import {
  readWorkflowRun,
  startedRun,
  unreadableRunResult,
  waitForWorkflowRun,
  workflowRunOutputSchema,
  workflowRunResult,
} from './wait-for-workflow-run.js';
import { strictInput } from './schemas.js';

export function registerResumeWorkflowRun(server: McpServer, client: WiroClient, notes: RefusalNoteOptions = {}): void {
  server.registerTool(
    'resume_workflow_run',
    {
      title: 'Resume a Wiro workflow run',
      description: 'Continue a workflow run that failed or stopped at a breakpoint, on the '
        + 'same run token. Steps run as the run started them, with the same inputs and '
        + 'settings: changes saved to the workflow since then apply to new runs only. '
        + 'Completed steps are kept and not charged again; failed, skipped '
        + 'and not-yet-run steps run again as new model runs and are charged to the wallet '
        + 'that paid for the original run. Before resuming, give the user the expected cost in one '
        + 'line and wait for their yes, even when they asked you to continue this run. Use it only when '
        + 'wait_for_workflow_run reports `canResume: true`.',
      inputSchema: strictInput({
        workflowtoken: z.string().min(1).describe('The run token of a failed or stopped run.'),
        breakpoint_node_id: z.string().max(100).nullable().optional()
          .describe('Optional step id to stop after this time. Leave it out and a failed run keeps the '
            + 'breakpoint it started with, while a stopped run runs to the end. Pass null to run to the end.'),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(DEFAULT_WAIT_SECONDS)
          .describe(`How long to wait for the result (0-${MAX_WAIT_SECONDS} seconds, default ${DEFAULT_WAIT_SECONDS}).`),
      }),
      outputSchema: workflowRunOutputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ workflowtoken, breakpoint_node_id, wait_seconds }, extra) => {
      try {
        const body: Record<string, unknown> = { workflowtoken };
        if (breakpoint_node_id !== undefined) body.breakpointNodeId = breakpoint_node_id;
        try {
          requireApiSuccess(
            await client.post<ApiEnvelope>('/Workflow/RunResume', body, extra.signal),
            'The run could not be resumed.',
          );
        } catch (error) {
          // A Model Access rule blocks a model of the steps left to run.
          if (hasErrorCode(error, MODEL_ACCESS_CODE)) {
            throw new Error(`${(error as Error).message} ${modelAccessNote(notes)}`);
          }
          if (hasErrorCode(error, SPEND_LIMIT_CODE)) {
            throw new Error(`${(error as Error).message} ${spendLimitNote((error as Error).message, notes)}`);
          }
          if (isOutcomeUnknown(error)) {
            throw new Error(`The resume request was sent but no clear answer came back (${errorText(error)}). `
              + 'The run may already be running again and charging. Check it with wait_for_workflow_run '
              + '(wait_seconds 0) before resuming again.');
          }
          throw error;
        }

        try {
          const { run } = wait_seconds > 0
            ? await waitForWorkflowRun(client, workflowtoken, wait_seconds, extra)
            : await readWorkflowRun(client, workflowtoken, extra.signal);
          return workflowRunResult(run);
        } catch (error) {
          const refusal = keyAccessRefusal(error);
          if (refusal) return unreadableRunResult(workflowtoken, refusal.sentence, 'Do not resume it again.');
          return workflowRunResult(startedRun(workflowtoken));
        }
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
