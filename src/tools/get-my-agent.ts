import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { errorResult } from '../utils/api.js';
import { customSkillEntries, pausedSkillTitles, resolveExistingCustomSkillKey, setupStillMissingNote } from '../utils/agent-config.js';
import {
  accountsText,
  connectionOf,
  connectionSchema,
  connectionStateText,
  connectorLabel,
  listCatalogTitles,
  listConnections,
  structuredConnection,
  type AgentConnection,
} from '../utils/agent-connectors.js';
import { textBlock } from '../utils/quoted-text.js';
import { DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS } from '../utils/poll.js';
import {
  activeSkillTitles,
  agentDetailSchema,
  describeAgentStatus,
  formatAgentDetail,
  isTransitionalStatus,
  nextStepForAgent,
  readAgentDetail,
  readAgentStatus,
  readStatusAdvice,
  toAgentDetail,
  waitForAgentToSettle,
} from '../utils/user-agent.js';
import { isPlainTeamMember } from '../utils/workspace.js';
import { nextActionSchema, strictInput } from './schemas.js';

const codeList = (slugs: readonly string[]): string => slugs.map(slug => `\`${slug}\``).join(', ');

/** The chosen connectors with no connection, when the connections were read. */
function unconnectedChosen(chosen: readonly string[] | undefined, connections: AgentConnection[] | null): string[] {
  return chosen && connections ? chosen.filter(slug => !connectionOf(connections, slug)) : [];
}

/**
 * The connectors chosen when the agent was built, and the ones with no connection yet when the connections were read.
 * A chosen connector with no connection is not a fault: choosing connects nothing. One the catalog no longer offers
 * (`offered`, when it was read) cannot be connected, so it is not offered for connecting.
 */
function chosenConnectorsLine(
  chosen: readonly string[] | undefined,
  connections: AgentConnection[] | null,
  offered: ReadonlySet<string> | null,
): string[] {
  if (!chosen?.length) return [];
  const slugs = codeList(chosen);
  if (!connections) return ['', `Chosen when it was built: ${slugs}. Choosing connects nothing; connect_agent_connector connects each one.`];
  const unconnected = unconnectedChosen(chosen, connections);
  if (unconnected.length === 0) return ['', `Chosen when it was built: ${slugs}, each one listed above.`];
  const gone = offered ? unconnected.filter(slug => !offered.has(slug)) : [];
  const open = unconnected.filter(slug => !gone.includes(slug));
  return ['', [
    `Chosen when it was built: ${slugs}.`,
    ...(open.length > 0
      ? [`Choosing connects nothing, and these have no connection yet: ${codeList(open)}. connect_agent_connector connects each one, and list_agent_connectors with a slug shows what the user provides.`]
      : []),
    ...(gone.length > 0 ? [`The catalog no longer offers ${codeList(gone)}, so ${gone.length > 1 ? 'they' : 'it'} cannot be connected.`] : []),
  ].join(' ')];
}

/** The agent's connectors as a section of the text, then the ones chosen when it was built. */
function connectorLines(
  connections: AgentConnection[] | null,
  chosen?: readonly string[],
  offered: ReadonlySet<string> | null = null,
): string[] {
  const chosenLine = chosenConnectorsLine(chosen, connections, offered);
  if (!connections) return ['', '### Connectors', '', 'The connectors could not be read; list_agent_connectors with agent_guid lists them.', ...chosenLine];
  if (connections.length === 0) {
    return ['', '### Connectors', '', 'None connected. list_agent_connectors lists the outside services it can connect.', ...chosenLine];
  }
  return ['', '### Connectors', '', ...connections.map((connection) => {
    const accounts = accountsText(connection);
    const since = connection.status === 'connected' && connection.connectedAt ? ` since ${connection.connectedAt}` : '';
    return `- ${connectorLabel(connection)}: ${connectionStateText(connection)}${since}${accounts ? `; ${accounts}` : ''}`;
  }), ...chosenLine];
}

const entrySchema = z.object({
  key: z.string(),
  kind: z.enum(['custom_instruction', 'scheduled_task']),
  description: z.string().optional(),
  enabled: z.boolean(),
  interval: z.string().nullable(),
  text: z.string(),
  editable: z.boolean().optional()
    .describe('false: a scheduled task that comes with the agent\'s template. The agent runs this text, the template\'s, which cannot be changed; its schedule and on/off state can.'),
});

export function registerGetMyAgent(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'get_my_agent',
    {
      title: 'Get a deployed Wiro agent',
      description: 'Read the full state of one deployed agent: status (number and label), plan (Starter, Pro or Max) '
        + 'with any move set for its next renewal, the plans and their prices, its included AI usage in USD for the plan period, renewal to renewal (what the plan includes, used and left, then the Wiro balance that pays after it, and whether it is paused and why), what it spent this month, what that balance can pay a plan with (planBalanceUsd: deposits, store revenue and coupons that can pay a plan; a coupon limited to models does not count), when it last did anything, time zone, setup from chat (chatSetup), skills, chat channels, model settings with the rates of the models it can switch to, '
        + 'scheduled tasks and custom instructions (a long text is shortened; entry adds one entry\'s whole text), the '
        + 'state of each credential, its connectors with their state (connected, a sign-in started, needs a new '
        + 'sign-in, failed) and the accounts chosen, and the connectors chosen when it was built (chosenConnectors) '
        + 'with the ones not connected yet: choosing connects nothing. Values are never returned, only whether each one is filled, '
        + 'connected or missing. With wait_seconds it keeps reading until the agent is no longer stopping, '
        + 'queued or starting; when the wait runs out, follow the returned nextAction instead of repeating '
        + 'the action that started it. Statuses: 0 stopped, 1 stopping (also during a restart, '
        + 'which starts it again by itself), 2 queued, 3 starting, 4 running, 5 error, 6 setup required.',
      inputSchema: strictInput({
        agent_guid: z.string().min(1).max(100)
          .describe('The deployed agent\'s guid, from list_my_agents or deploy_agent.'),
        entry: z.string().min(1).max(80).optional()
          .describe('The key of one custom instruction or scheduled task, such as cs-brand-voice, or its bare name such as brand-voice. Adds that entry\'s whole text, which the list shortens when it is long. Read it before changing the entry with manage_agent_custom_skill.'),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).default(0)
          .describe(`Keep reading for up to this many seconds while the agent is stopping, queued or starting (0 to ${MAX_WAIT_SECONDS}, default 0 for an immediate read). 45 or less is safe for clients with a 60 second tool timeout; follow nextAction to keep waiting.`),
      }),
      outputSchema: {
        agent: agentDetailSchema,
        connectors: z.array(connectionSchema).optional()
          .describe('The agent\'s connectors, every state. Left out when they could not be read.'),
        settled: z.boolean(),
        waitedSeconds: z.number().nonnegative().optional(),
        advice: z.string(),
        entry: entrySchema.optional(),
        nextAction: nextActionSchema.optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ agent_guid, entry, wait_seconds }, extra) => {
      try {
        const guid = agent_guid.trim();
        let row = await readAgentDetail(client, guid, extra.signal);
        let waitedSeconds: number | undefined;
        let settled = !isTransitionalStatus(readAgentStatus(row));
        if (!settled && wait_seconds > 0) {
          const waited = await waitForAgentToSettle(client, guid, wait_seconds, extra, row);
          row = waited.row;
          settled = waited.settled;
          waitedSeconds = Math.round(waited.elapsedMs / 1000);
        }
        const agent = toAgentDetail(row);
        // The list shows the start of a long entry; the row holds its whole text.
        let full: z.infer<typeof entrySchema> | undefined;
        if (entry !== undefined) {
          const entries = customSkillEntries(row);
          const resolved = resolveExistingCustomSkillKey(entry, new Set(entries.map(item => item.key)));
          const found = resolved.key ? entries.find(item => item.key === resolved.key) : undefined;
          if (!found) {
            return errorResult(new Error(resolved.error
              ?? `This agent has no custom instruction or scheduled task named "${entry}". get_my_agent without entry lists its keys.`));
          }
          full = {
            key: found.key,
            kind: found.kind === 'scheduled_task' ? 'scheduled_task' : 'custom_instruction',
            ...(found.description ? { description: found.description } : {}),
            enabled: found.enabled,
            interval: found.interval,
            text: found.value,
            ...(found.templateText ? { editable: false } : {}),
          };
        }
        const plainMember = await isPlainTeamMember(client, row, extra.signal);
        // The connectors are read apart from the agent: an answer without them still says everything else.
        const connections = await listConnections(client, guid, extra.signal).catch((error: unknown) => {
          if (extra.signal.aborted) throw error;
          return null;
        });
        // Only for chosen connectors with no connection: the catalog says which ones it still offers. Without it, the
        // line names them all as left to connect.
        const offered = unconnectedChosen(agent.chosenConnectors, connections).length > 0
          ? await listCatalogTitles(client, extra.signal).then(
            rows => new Set(rows.map(row => row.slug)),
            (error: unknown) => {
              if (extra.signal.aborted) throw error;
              return null;
            },
          )
          : null;
        const titles = new Map([...activeSkillTitles(row), ...await pausedSkillTitles(client, agent.scheduledTasks, extra.signal)]);
        const advice = settled
          ? readStatusAdvice(agent, plainMember)
          : `The agent is still ${describeAgentStatus(agent.status).toLowerCase()}. Call get_my_agent again with wait_seconds to keep waiting.`;
        // A client that shows only the text still learns which tool gives each missing credential.
        const setupNote = plainMember ? null : setupStillMissingNote(agent.missingCredentials);
        const nextAction = !settled && wait_seconds > 0
          ? {
            tool: 'get_my_agent',
            arguments: { agent_guid: guid, wait_seconds: DEFAULT_WAIT_SECONDS },
            reason: 'The agent has not settled yet. Keep waiting; do not repeat the action that started it.',
          }
          : nextStepForAgent(agent, DEFAULT_WAIT_SECONDS, plainMember);

        return {
          content: [{
            type: 'text' as const,
            text: [
              formatAgentDetail(agent, plainMember, titles, connectorLines(connections, agent.chosenConnectors, offered)),
              ...(full ? [
                '',
                `### \`${full.key}\` in full`,
                ...(full.editable === false ? ['', 'It comes with the agent\'s template: the agent runs this text, the template\'s, which cannot be changed. Its schedule and on/off state can.'] : []),
                '',
                ...textBlock(full.text),
              ] : []),
              ...(setupNote ? ['', setupNote] : []),
              '',
              advice,
            ].join('\n'),
          }],
          structuredContent: {
            agent,
            ...(connections ? { connectors: connections.map(structuredConnection) } : {}),
            settled,
            ...(waitedSeconds !== undefined ? { waitedSeconds } : {}),
            advice,
            ...(full ? { entry: full } : {}),
            ...(nextAction ? { nextAction } : {}),
          },
        };
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
