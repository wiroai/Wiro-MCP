import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import {
  ApiResultError,
  asString,
  errorResult,
  errorText,
  hasErrorCode,
  isPlainObject,
  requireApiSuccess,
  toNumber,
  type ApiEnvelope,
} from '../utils/api.js';
import { DEFAULT_WAIT_SECONDS } from '../utils/poll.js';
import {
  AGENT_AI_USAGE,
  AGENT_PLANS,
  balanceShortfall,
  deployedAgentSchema,
  describeAgentStatus,
  formatUsd,
  MIN_RUN_BALANCE_USD,
  nextStepForAgent,
  isWalletNotRead,
  outcomeUnknown,
  planLineText,
  planName,
  planPricingSchema,
  readAgentDetail,
  sameAmount,
  shortBalanceNote,
  skillLabel,
  skillOffTasksNote,
  taskLabel,
  taskNamedByWiro,
  toAgentDetail,
  toDeployedAgent,
  toPlanPricing,
  toStringArray,
  WIRO_PROJECT_CREDENTIAL,
  type AgentDetail,
} from '../utils/user-agent.js';
import {
  APPROVAL_POLICY_KEY,
  holdsSecretMask,
  humanizeCustomSkillKey,
  isFilledValue,
  keyList,
  pausedSkillTitles,
  resolveDeployCustomSkills,
  SECRET_MASK_TEXT,
  type DeployCustomSkill,
  type TemplateCustomSkill,
} from '../utils/agent-config.js';
import { readTemplateRow, toSkillSummary, toTemplateDetail, type SkillSummary } from '../utils/agent-catalog.js';
import { CONNECTOR_SLUG, listCatalogTitles } from '../utils/agent-connectors.js';
import { quotedBlock, quotedSpan } from '../utils/quoted-text.js';
import { CHAT_SETUP_DESCRIPTION, CHAT_SETUP_MODES, chatSetupLabel } from '../utils/agent-setup.js';
import { readPayingWallet, type PayingWallet } from '../utils/workspace.js';
import { nextActionSchema, strictInput } from './schemas.js';

// Agent plans are paid only from the Wiro balance, never by card.
const PAID_FROM = 'The Wiro balance of the connected project\'s workspace: the team wallet for a team '
  + 'project, otherwise the personal wallet.';

// A team deploy starts with collaborative chats, and a deploy cannot set this.
const TEAM_CHATS_MODE = 'collaborative';
const TEAM_CHATS_NOTE = 'A team agent starts with collaborative chats, so every member of the team sees all its chats. After '
  + 'the deploy, update_agent with team_session_mode "private" gives each person their own chat history; the change restarts the agent.';

// What a Wiro project takes once the agent exists.
const BIND_AFTER_DEPLOY = 'bind_agent_project connects a project after deployment, with no key to paste.';

function bindAfterDeployNote(credentials: Array<{ key: string }>): string {
  return credentials.some(item => item.key === WIRO_PROJECT_CREDENTIAL) ? ` ${BIND_AFTER_DEPLOY}` : '';
}

const DEFAULT_TASKS_NOTE = `They came with this build, with default text and schedules, and every run uses ${AGENT_AI_USAGE}. `
  + 'Agree with the user which to keep: manage_agent_custom_skill (upsert) changes a task\'s text or schedule, and '
  + 'enabled false turns it off.';

// What an agent deployed without a time zone runs on.
const DEFAULT_TIME_ZONE = 'UTC';

/** A time zone's name as given, or an error for a name that is none, before anything is quoted. */
function checkedTimeZone(value: string | undefined): string | undefined {
  const zone = value?.trim();
  if (!zone) return undefined;
  try {
    // An offset such as "+03:00" is not a name: it knows no daylight saving time, and Wiro refuses it.
    if (!/^[A-Za-z]/.test(zone)) throw new RangeError(zone);
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return zone;
  } catch {
    throw new Error(`Nothing was quoted or deployed: timezone ${quotedSpan(zone)} is not a time zone. Use an IANA name such as `
      + '"Europe/Istanbul", or leave it out for UTC.');
  }
}

const quoteApprovalPolicySchema = z.object({
  enabled: z.boolean(),
  note: z.string(),
  text: z.string().optional(),
});

const quoteCustomSkillSchema = z.object({
  key: z.string(),
  kind: z.enum(['skill', 'scheduled_task']),
  interval: z.string().optional(),
  enabled: z.boolean().optional(),
  replacesTemplateEntry: z.boolean(),
});

const quoteWalletSchema = z.object({
  kind: z.enum(['personal', 'team', 'unknown']),
  teamName: z.string().optional(),
  organizationName: z.string().optional(),
  balanceUsd: z.number().optional(),
  storeRevenueUsd: z.number().optional()
    .describe('The part of balanceUsd that is store revenue, when there is any.'),
  couponCreditUsd: z.number().optional()
    .describe('The part of balanceUsd that is coupon credit, when there is any. Coupon credit limited to certain models does not pay a plan.'),
});

const quoteSchema = z.object({
  kind: z.enum(['template', 'custom']),
  template: z.object({ guid: z.string(), slug: z.string(), title: z.string() }).optional(),
  title: z.string(),
  tier: z.enum(AGENT_PLANS)
    .describe('The plan this quote is for: starter, pro or max.'),
  priceUsd: z.number(),
  includedUsageUsd: z.number()
    .describe('The AI usage the plan includes each month, in USD. After it, the agent uses the Wiro balance of its workspace.'),
  paidFrom: z.string(),
  wallet: quoteWalletSchema.optional()
    .describe('The wallet this charge comes from, as far as it can be read.'),
  pricing: planPricingSchema.optional()
    .describe('What each plan costs every 30 days, with the AI usage it includes each month. Every plan includes every skill.'),
  teamSessionMode: z.string().optional()
    .describe('In a team workspace: the chat mode the new agent starts with.'),
  chatSetup: z.enum(CHAT_SETUP_MODES).optional()
    .describe('Setup from chat as chosen with chat_setup. Left out, the agent starts with the default, all.'),
  skills: z.array(z.string()).optional(),
  credentialsNeeded: z.array(z.object({ key: z.string(), title: z.string() })),
  connectorsSuggested: z.array(z.string()).optional()
    .describe('The connectors the template suggests, or a custom build\'s skills work with, by slug. The deploy connects none of them: connect_agent_connector connects each one afterwards.'),
  connectorsChosen: z.array(z.string()).optional()
    .describe('The connectors chosen with connectors, by slug, sorted: the agent keeps them and its Connectors tab lists them first. The deploy connects none of them: connect_agent_connector connects each one afterwards.'),
  customSkills: z.array(quoteCustomSkillSchema).optional(),
  approvalPolicy: quoteApprovalPolicySchema.optional()
    .describe('What custom_skills does to the agent\'s approval policy. Tell the user before they approve.'),
});

type Quote = z.infer<typeof quoteSchema>;

const customSkillSchema = z.object({
  key: z.string().min(1).max(70)
    .describe('The entry\'s key: a full key (cs-... or cs-cron-...) or a bare slug such as "weekly-report" (lowercase letters, digits, single dashes). A bare slug names the template\'s own entry of that name when it has one; otherwise it becomes cs-<slug>, or cs-cron-<slug> with interval.'),
  value: z.string().max(20_000).optional()
    .describe('The instruction text the agent follows, or the prompt a scheduled task runs. Required for a new entry. Leave it out for an entry that comes with the template: a custom skill then keeps the template\'s text, and a scheduled task the template wrote a text for always runs that text, which cannot be changed: only its interval and enabled can.'),
  description: z.string().max(500).optional()
    .describe('Short description shown in the dashboard.'),
  interval: z.string().max(100).optional()
    .describe('A 5-field cron expression in the agent\'s time zone (timezone, UTC when it is left out), for example "0 9 * * 1-5". Setting it makes the entry a scheduled task. Left out, a scheduled task that comes with the template keeps the template\'s schedule.'),
  enabled: z.boolean().optional()
    .describe('Whether the entry is on (default true). false turns off a scheduled task that comes with the template.'),
});

const deployedCustomSkillSchema = z.object({
  key: z.string(),
  kind: z.enum(['skill', 'scheduled_task']),
  interval: z.string().nullable().optional(),
  enabled: z.boolean().optional(),
  onAgent: z.boolean(),
});

const defaultScheduledTaskSchema = z.object({
  key: z.string(),
  interval: z.string(),
});

const pausedScheduledTaskSchema = z.object({
  key: z.string(),
  offSkills: z.array(z.array(z.string()))
    .describe('The skills that end the pause, as lists: turn on one skill from each list with apply_agent_skills.'),
});

type DeployEnvelope = ApiEnvelope & { useragents?: unknown; existingUserAgentGuid?: unknown };

/** A requested custom skill with what it is. known is false for an entry the customer named (taskLabel). */
function customSkillLine(skill: { key: string; kind: string; interval?: string | null; enabled?: boolean }, fromTemplate?: boolean, known = true): string {
  const details = [
    skill.kind === 'scheduled_task' ? 'scheduled task' : 'custom skill',
    skill.interval ? `runs on "${skill.interval}"` : null,
    skill.enabled === false ? 'turned off' : null,
    fromTemplate ? 'replaces the template\'s entry' : null,
  ].filter(Boolean).join(', ');
  return `${taskLabel(skill.key, known)} (${details})`;
}

/** What custom_skills does to the approval policy, for the quote. A policy that is off is not read, so only one that is on shows its text. */
function quoteApprovalPolicy(skills: DeployCustomSkill[]): z.infer<typeof quoteApprovalPolicySchema> | undefined {
  const policy = skills.find(skill => skill.key === APPROVAL_POLICY_KEY);
  if (!policy) return undefined;
  if (policy.enabled === false) {
    return {
      enabled: false,
      note: 'This deploy starts the agent with its approval policy turned off. It can then post, send or change things on outside services by itself, such as from a scheduled task, without waiting for the user\'s yes.',
    };
  }
  if (policy.value === undefined) return undefined;
  return {
    enabled: true,
    note: 'This deploy sets the agent\'s approval policy to the text below. That text decides what the agent can post, send or change on outside services by itself, without waiting for the user\'s yes.',
    text: policy.value,
  };
}

/** The Wiro balance a quote charges, named when the connection can read it. */
function paidFromText({ workspace }: PayingWallet): string {
  if (workspace.kind === 'personal') return 'Your Wiro balance (the personal wallet).';
  if (workspace.kind !== 'team') return PAID_FROM;
  const team = workspace.teamName?.trim() ? `the team ${quotedSpan(workspace.teamName)}` : 'the connected project\'s team';
  return `The Wiro balance of ${team}${workspace.organizationName?.trim() ? ` (${quotedSpan(workspace.organizationName)})` : ''}.`;
}

function quoteWallet({ workspace, balanceUsd, storeRevenueUsd, couponCreditUsd }: PayingWallet): z.infer<typeof quoteWalletSchema> | undefined {
  if (workspace.kind === 'unknown' && balanceUsd === null) return undefined;
  return {
    kind: workspace.kind,
    ...(workspace.teamName ? { teamName: workspace.teamName } : {}),
    ...(workspace.organizationName ? { organizationName: workspace.organizationName } : {}),
    ...(balanceUsd !== null ? { balanceUsd } : {}),
    ...(storeRevenueUsd ? { storeRevenueUsd } : {}),
    ...(couponCreditUsd ? { couponCreditUsd } : {}),
  };
}

/**
 * What the paying wallet holds, in its parts when it holds more than deposits. A plan is paid from deposits, store
 * revenue and coupon credit that is not limited to certain models, so coupon credit is named with that rule.
 */
function walletHoldsText(wallet: Quote['wallet']): string {
  if (wallet?.balanceUsd === undefined) return 'get_account shows the balance.';
  const store = wallet.storeRevenueUsd ?? 0;
  const coupon = wallet.couponCreditUsd ?? 0;
  if (!store && !coupon) return `It holds ${formatUsd(wallet.balanceUsd)}.`;
  const deposits = Math.round((wallet.balanceUsd - store - coupon) * 100) / 100;
  const parts = [
    `${formatUsd(deposits)} in deposits`,
    ...(coupon ? [`${formatUsd(coupon)} in coupon credit`] : []),
    ...(store ? [`${formatUsd(store)} in store revenue`] : []),
  ];
  const listed = parts.length > 2 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts.join(' and ');
  return `It holds ${formatUsd(wallet.balanceUsd)}: ${listed}.`
    + (coupon ? ' Coupon credit pays the plan only when it is not limited to certain models.' : '');
}

/** The plans that were not asked for, with their prices and the AI usage each includes. */
function otherPlansLine(quote: Quote): string | null {
  const others = quote.pricing ? planLineText(quote.pricing, quote.tier) : '';
  return others ? `- Other plans: ${others}. Every plan includes every skill and connector.` : null;
}

/** What the plan's included AI usage pays for, and what pays after it. */
function includedUsageLine(includedUsd: number): string {
  return `- AI usage: the plan includes ${formatUsd(includedUsd)} a month for the agent's chat and scheduled tasks. After it, `
    + `the agent uses the Wiro balance of its workspace, and a new turn then needs ${formatUsd(MIN_RUN_BALANCE_USD)} there. Model runs it starts, for images, `
    + 'videos or voice calls, are billed to the wallet of the workspace that owns the Wiro project connected to the agent.';
}

function credentialList(items: Array<{ key: string; title: string }>): string {
  return items.map(item => `${item.title} (\`${item.key}\`)`).join(', ');
}

/** Who names a quote's connectors: the template, or a custom build's skills. */
function suggestedBy(quote: Quote): string {
  return quote.kind === 'template' ? 'the template suggests' : 'its skills work with';
}

/** The suggested connectors the user did not also choose, so a line never names a connector twice. */
function suggestedOnly(quote: Quote): string[] {
  return (quote.connectorsSuggested ?? []).filter(slug => !quote.connectorsChosen?.includes(slug));
}

function slugList(slugs: readonly string[]): string {
  return slugs.map(slug => `\`${slug}\``).join(', ');
}

/** The time zone the new agent starts with. The structured quote has no key for it: a client that listed an earlier version refuses one. */
function quoteTimeZoneLine(timeZone: string | undefined): string {
  return timeZone
    ? `- Time zone: ${timeZone}. Its scheduled tasks run on it.`
    : `- Time zone: ${DEFAULT_TIME_ZONE}, since no timezone was given. Its scheduled tasks run on it. When you know the user's own, call again with timezone first.`;
}

/** titles names a custom build's skills as people see them. */
function quoteText(quote: Quote, timeZone: string | undefined, credentials?: Record<string, unknown>, titles?: ReadonlyMap<string, string>): string {
  const what = quote.kind === 'template'
    ? `${quote.title}, from the template ${quote.template?.title ?? ''} (\`${quote.template?.slug ?? ''}\`)`
    : `${quote.title}, a custom build${quote.skills?.length ? ` with ${quote.skills.map(name => skillLabel(name, titles)).join(', ')}` : ' with no extra skills'}`;
  const lines = [
    '## Deployment quote (nothing charged yet)',
    '',
    `- Agent: ${what}`,
    `- Plan: ${planName(quote.tier)}`,
    `- Price: ${formatUsd(quote.priceUsd)} now, then ${formatUsd(quote.priceUsd)} every 30 days until the plan is cancelled`,
    includedUsageLine(quote.includedUsageUsd),
    `- Paid from: ${quote.paidFrom} ${walletHoldsText(quote.wallet)}`,
  ];
  const otherPlans = otherPlansLine(quote);
  if (otherPlans) lines.push(otherPlans);
  lines.push(quoteTimeZoneLine(timeZone));
  if (quote.teamSessionMode) lines.push(`- Chats: ${TEAM_CHATS_NOTE}`);
  if (quote.chatSetup) lines.push(`- Setup from chat: ${chatSetupLabel(quote.chatSetup)}`);
  if (quote.customSkills?.length) {
    const scheduled = quote.customSkills.some(skill => skill.kind === 'scheduled_task');
    lines.push(`- Custom skills and scheduled tasks: ${quote.customSkills.map(skill => customSkillLine(skill, skill.replacesTemplateEntry)).join('; ')}.${scheduled ? ` Scheduled tasks run in ${timeZone ?? DEFAULT_TIME_ZONE} time, and every run uses ${AGENT_AI_USAGE}.` : ''}`);
  }
  if (quote.kind === 'custom') {
    lines.push(`- Scheduled tasks: a custom build comes with the tasks its skills bring, and every run uses ${AGENT_AI_USAGE}. The deploy result names the tasks that are on, and they can be changed or turned off. A build whose skills bring none gets a starter task, which stays off until it is written and turned on with manage_agent_custom_skill.`);
  }
  if (quote.connectorsChosen?.length) {
    lines.push(`- Connectors chosen: ${slugList(quote.connectorsChosen)}. The deploy connects none of them: the agent keeps them, its Connectors tab lists them first, and connect_agent_connector connects each one afterwards (list_agent_connectors with a slug shows what the user provides for it).`);
  }
  const suggested = suggestedOnly(quote);
  if (suggested.length > 0) {
    lines.push(`- ${quote.connectorsChosen?.length ? 'Other connectors' : 'Connectors'} ${suggestedBy(quote)}: ${slugList(suggested)}. The deploy connects none of them: connect_agent_connector connects each one afterwards, and list_agent_connectors with a slug shows what the user provides for it.`);
  }
  // Only the deploy result can say a carried credential is complete: it may need more fields.
  const toProvide = quote.credentialsNeeded.filter(item => !isFilledValue(credentials?.[item.key]));
  const provided = quote.credentialsNeeded.filter(item => isFilledValue(credentials?.[item.key]));
  if (toProvide.length > 0) {
    lines.push(`- After deployment the user must provide: ${credentialList(toProvide)}.${bindAfterDeployNote(toProvide)}`);
  }
  if (provided.length > 0) {
    lines.push(`- Provided in this call: ${credentialList(provided)}. The deploy result names any still missing.`);
  }
  if (quote.approvalPolicy) {
    lines.push(`- Approval policy: ${quote.approvalPolicy.note} Say so when you ask the user to approve.`);
    if (quote.approvalPolicy.text) lines.push('', ...quotedBlock('Approval policy text, from custom_skills:', quote.approvalPolicy.text));
  }
  return lines.join('\n');
}

/** Where each requested custom skill ended up on the new agent. */
function deployedCustomSkills(agent: AgentDetail, requested: DeployCustomSkill[]): Array<z.infer<typeof deployedCustomSkillSchema>> {
  const tasks = [...agent.scheduledTasks, ...agent.customInstructions];
  return requested.map(skill => {
    const found = tasks.find(task => task.key === skill.key);
    return {
      key: skill.key,
      kind: skill.kind,
      ...(found ? { interval: found.interval ?? null, enabled: found.enabled } : {}),
      onAgent: found !== undefined,
    };
  });
}

/** The scheduled tasks a custom build came with that are already on and run, with the schedule they came with. */
function defaultScheduledTasks(agent: AgentDetail, quote: Quote, requested: DeployCustomSkill[]): Array<z.infer<typeof defaultScheduledTaskSchema>> {
  if (quote.kind !== 'custom') return [];
  const ownKeys = new Set(requested.map(skill => skill.key));
  return agent.scheduledTasks.flatMap(task => (task.enabled && !task.skillOff && task.interval && !ownKeys.has(task.key)
    ? [{ key: task.key, interval: task.interval }]
    : []));
}

/** The scheduled tasks a custom build came with that are on but paused until skills they need are on. */
function pausedScheduledTasks(agent: AgentDetail, quote: Quote, requested: DeployCustomSkill[]): Array<z.infer<typeof pausedScheduledTaskSchema>> {
  if (quote.kind !== 'custom') return [];
  const ownKeys = new Set(requested.map(skill => skill.key));
  return agent.scheduledTasks.flatMap(task => (task.enabled && task.skillOff && !ownKeys.has(task.key)
    ? [{ key: task.key, offSkills: task.offSkills ?? [] }]
    : []));
}

function startsCollaborative(agent: AgentDetail): boolean {
  return agent.workspace === 'team' && agent.teamSessionMode === TEAM_CHATS_MODE;
}

/**
 * What became of the connectors chosen with the deploy, from the new agent's own row: kept, or not kept by a Wiro
 * that keeps no choice (its row has no chosenConnectors).
 */
function chosenConnectorsText(agent: AgentDetail, quote: Quote): string | null {
  const chosen = quote.connectorsChosen ?? [];
  if (chosen.length === 0) return null;
  const kept = agent.chosenConnectors;
  if (kept === undefined) {
    return `Connectors chosen: ${slugList(chosen)}. This Wiro did not keep the choice on the agent, so its Connectors tab does not list them first; connect_agent_connector still connects each one.`;
  }
  const missing = chosen.filter(slug => !kept.includes(slug));
  return `Connectors chosen: ${slugList(chosen)}${missing.length > 0 ? `, of which the agent kept all but ${slugList(missing)}` : ', kept on the agent'}. None is connected yet: connect_agent_connector connects each one, and list_agent_connectors with a slug shows what the user provides.`;
}

function deployedText(
  agent: AgentDetail,
  quote: Quote,
  chargedUsd: number | null,
  customSkills: Array<z.infer<typeof deployedCustomSkillSchema>>,
  defaultTasks: Array<z.infer<typeof defaultScheduledTaskSchema>>,
  pausedTasks: Array<z.infer<typeof pausedScheduledTaskSchema>>,
  titles: ReadonlyMap<string, string>,
): string {
  const lines = [
    '## Agent deployed',
    '',
    `- Agent: ${agent.title} (\`${agent.guid}\`)`,
    `- Status: ${describeAgentStatus(agent.status)}. It starts on its own; get_my_agent with wait_seconds follows it.`,
    `- Plan: ${planName(agent.tier ?? quote.tier)}`,
    `- Charged: ${formatUsd(chargedUsd ?? quote.priceUsd)} from the Wiro balance. The plan renews from it every 30 days until it is cancelled.`,
    `- AI usage: the plan includes ${formatUsd(agent.usage.includedUsd || quote.includedUsageUsd)} a month; after it, the agent uses the Wiro balance of its workspace.`,
  ];
  const saved = customSkills.filter(skill => skill.onAgent);
  const missing = customSkills.filter(skill => !skill.onAgent);
  // Each saved entry is named from the new agent's own row, as get_my_agent names it.
  const onAgent = new Map([...agent.scheduledTasks, ...agent.customInstructions].map(task => [task.key, task]));
  if (saved.length > 0) {
    lines.push(`- Custom skills saved: ${saved.map(skill => customSkillLine(skill, false, taskNamedByWiro(onAgent.get(skill.key) ?? {}))).join('; ')}`);
  }
  if (missing.length > 0) {
    lines.push(`- Not found on the new agent: ${missing.map(skill => `\`${skill.key}\``).join(', ')}. get_my_agent shows its custom skills; manage_agent_custom_skill adds them.`);
  }
  lines.push(`- Time zone: ${agent.timezone?.trim() || DEFAULT_TIME_ZONE}. Its scheduled tasks run on it, and update_agent (timezone) changes it.`);
  if (startsCollaborative(agent)) lines.push(`- Chats: ${TEAM_CHATS_NOTE}`);
  if (agent.chatSetup) lines.push(`- Setup from chat: ${chatSetupLabel(agent.chatSetup)}. update_agent (chat_setup) changes it.`);
  if (defaultTasks.length > 0) {
    lines.push(`- Scheduled tasks on by default: ${defaultTasks.map(task => `${taskLabel(task.key)} (runs on "${task.interval}")`).join(', ')}. ${DEFAULT_TASKS_NOTE}`);
  }
  if (pausedTasks.length > 0) {
    lines.push(`- Scheduled tasks that came with this build but are paused:${skillOffTasksNote(pausedTasks.map(task => ({ ...task, skillOff: true })), titles, 'is paused')}`);
  }
  if (agent.missingCredentials.length > 0) {
    lines.push(`- Missing credentials: ${agent.missingCredentials.map(item => `${item.title} (\`${item.key}\`)`).join(', ')}. Skills that need them fail until they are set.${bindAfterDeployNote(agent.missingCredentials)}`);
  }
  const chosenLine = chosenConnectorsText(agent, quote);
  if (chosenLine) lines.push(`- ${chosenLine}`);
  const suggested = suggestedOnly(quote);
  if (suggested.length > 0) {
    lines.push(`- ${quote.connectorsChosen?.length ? 'Other connectors' : 'Connectors'} to connect: ${slugList(suggested)}, the ones ${suggestedBy(quote)}. connect_agent_connector connects each one; list_agent_connectors with a slug shows what the user provides.`);
  }
  lines.push(`- Dashboard: ${agent.dashboardUrl}`);
  return lines.join('\n');
}

// The most connectors a deploy can choose, as Wiro counts them (each once).
const MAX_CHOSEN_CONNECTORS = 50;

export function registerDeployAgent(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'deploy_agent',
    {
      title: 'Deploy a Wiro agent',
      description: 'Deploy a new agent from a template or as a custom build from chosen skills. In a team '
        + 'workspace only a team admin can deploy; anyone else is refused before anything is created or charged. This costs '
        + 'money: the first 30 days are paid from the Wiro balance of the connected project\'s workspace '
        + '(a team project pays from the team\'s balance), never by card, and the plan renews from that balance every 30 '
        + 'days until it is cancelled. A plan payment counts the balance\'s deposits, store revenue and coupon credit '
        + 'that is not limited to certain models. Without confirm: true the tool only returns the exact quote. Show it to '
        + 'the user, get their approval, then repeat the call with confirm: true and confirm_charge_usd set to '
        + 'the quoted price; if the price changed in between, nothing is charged and a new quote comes back. '
        + 'Never repeat a confirmed deploy that timed out or whose outcome is unknown without checking '
        + 'list_my_agents first. A refusal that says nothing was created or charged, such as one for balance, '
        + 'can be confirmed again once its cause is fixed and the user says yes; one for balance says how much to '
        + 'add on wiro.ai. The '
        + 'agent starts on its own after deployment. Credentials can be added later with set_agent_credentials or, for '
        + 'a Wiro project, bind_agent_project, and outside services connected with connect_agent_connector (the quote '
        + 'names the connectors a template suggests or a custom build\'s skills work with), but work that needs them does not run until then. '
        + 'connectors chooses outside services for the agent, as the build page on wiro.ai does: it connects none of them, '
        + 'and the agent keeps them to be connected after the deploy. A custom build also gets '
        + 'the scheduled tasks its skills come with; the result names the ones that are on, and they can be changed or '
        + 'turned off. A build whose skills bring none gets a starter task, which stays off until it is written and turned '
        + 'on with manage_agent_custom_skill. The plan (tier) sets the price, which it also includes as AI usage each '
        + 'month, the same for every template and custom build, and every '
        + 'plan includes every skill and connector. After the included usage, the agent uses the Wiro balance of its '
        + 'workspace. The quote names the wallet '
        + 'and the other plans\' prices. '
        + 'In a team workspace the agent starts with collaborative chats, which every team member sees; update_agent '
        + 'changes that after the deploy. To change a template\'s '
        + 'skills, deploy it first and then use apply_agent_skills. get_playbook describes the whole flow.',
      inputSchema: strictInput({
        template: z.string().min(1).max(200).optional()
          .describe('Template slug or guid from list_agent_templates. Leave it out for a custom build.'),
        custom: z.boolean().default(false)
          .describe('true for a custom build from `skills` instead of a template.'),
        skills: z.array(z.string().min(1).max(100)).max(60).optional()
          .describe('Custom build only: skill names from list_agent_skills. Skills they depend on are added automatically. Skills do not change the price: the plan sets it. An empty list deploys an agent with no extra skills.'),
        title: z.string().trim().min(1).max(200).optional()
          .describe('Name of the new agent. Required for a custom build. A template deploy defaults to the template title.'),
        tier: z.enum(AGENT_PLANS)
          .describe('The plan: starter, pro or max, smallest first. Each has a fixed monthly price that it also includes as AI usage each month, so a larger plan includes more. Every plan includes every skill. get_agent_template and the quote show the prices.'),
        description: z.string().max(5_000).optional()
          .describe('Optional description of the agent.'),
        cover: z.url().max(2_048).optional()
          .describe('Optional https image URL for the agent cover. A template deploy shows the template cover when it is left out.'),
        credentials: z.record(z.string(), z.record(z.string(), z.unknown())).optional()
          .describe('Optional credential values stored at deployment, keyed by credential key and then field key, for example {"telegram": {"bottoken": "...", "allowedusers": ["123456789"]}}. A chat channel group must contain every required field. Values are never shown back. Other credentials are better set after deployment with set_agent_credentials, which reports field errors; connectors connect after deployment with connect_agent_connector.'),
        custom_skills: z.array(customSkillSchema).max(20).optional()
          .describe('Optional custom instructions or scheduled tasks added at deployment, or changes to the ones the template comes with. They are checked before the quote.'),
        chat_setup: z.enum(CHAT_SETUP_MODES).optional()
          .describe(`${CHAT_SETUP_DESCRIPTION} Left out, the agent starts with "all". Set it here to deploy an agent for customers with it off from the start; update_agent changes it later.`),
        timezone: z.string().max(100).optional()
          .describe('Optional: the user\'s IANA time zone, such as "Europe/Istanbul" or "America/New_York". The agent\'s scheduled tasks run on it, and the agent reads and gives times in it. Send the user\'s own when you know it, without asking for it. Left out, the agent starts in UTC; update_agent changes it later.'),
        connectors: z.array(z.string().min(1).max(30)).optional()
          .describe('Optional: connectors to choose for the agent, by slug from list_agent_connectors, such as ["gmail", "notion"], at most 50 different ones, as the Connectors step of the build page on wiro.ai picks them. Choosing connects nothing and asks for no key: the agent keeps them, its Connectors tab lists them first, and connect_agent_connector connects each one after the deploy. They are checked against the catalog before the quote. A chat channel such as telegram is not a connector: it is set with credentials.'),
        confirm_charge_usd: z.number().min(0).max(100_000).optional()
          .describe('With confirm: true, the price the user approved, from the quote\'s nextAction (quote.priceUsd). Required to deploy. If a fresh quote no longer matches it, nothing is charged and the new quote is returned.'),
        confirm: z.boolean().default(false)
          .describe('false returns only the quote. true deploys the agent and charges the Wiro balance. Set it only after the user approved the quoted price.'),
      }),
      outputSchema: {
        stage: z.enum(['quote', 'deployed', 'duplicate', 'retry_later']),
        quote: quoteSchema,
        priceChanged: z.boolean().optional(),
        agent: deployedAgentSchema.optional(),
        existingAgentGuid: z.string().optional(),
        chargedUsd: z.number().nullable().optional(),
        customSkills: z.array(deployedCustomSkillSchema).optional(),
        defaultScheduledTasks: z.array(defaultScheduledTaskSchema).optional()
          .describe('The scheduled tasks a custom build came with that are already on and run, with the schedule they came with.'),
        pausedScheduledTasks: z.array(pausedScheduledTaskSchema).optional()
          .describe('The scheduled tasks a custom build came with that are on but paused until skills they need are on.'),
        message: z.string(),
        nextAction: nextActionSchema.optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      let deploySent = false;
      // Whose balance pays, for the words after a refusal for balance.
      let payerKind: 'personal' | 'team' | 'unknown' = 'unknown';
      try {
        const { template, custom, tier, confirm } = args;
        const templateRef = template?.trim();
        if (templateRef && custom) throw new Error('Pass either template or custom: true, not both.');
        if (!templateRef && !custom) {
          throw new Error('Pass template (a slug or guid from list_agent_templates), or custom: true with skills from list_agent_skills.');
        }
        if (args.skills && !custom) {
          throw new Error('skills are only used for a custom build. Deploy the template first, then change its skills with apply_agent_skills.');
        }
        if (custom && !args.title) throw new Error('title is required for a custom build.');
        const timeZone = checkedTimeZone(args.timezone);

        const requestedCustomSkills = args.custom_skills ?? [];
        // Keys, schedules and empty texts are checked before anything is read.
        const syntax = resolveDeployCustomSkills(requestedCustomSkills, null);
        if (syntax.errors.length > 0) {
          throw new Error(`Nothing was deployed. Fix custom_skills:\n\n- ${syntax.errors.join('\n- ')}`);
        }
        // An agent's detail shows a saved secret as dots, which are never a value to store.
        const masked = Object.entries(args.credentials ?? {}).flatMap(([key, fields]) => Object.entries(fields)
          .filter(([, value]) => holdsSecretMask(value))
          .map(([field]) => `${key}.${field}`));
        if (masked.length > 0) {
          throw new Error(`Nothing was deployed: credentials ${keyList(masked)} ${masked.length > 1 ? 'hold' : 'holds'} `
            + `${SECRET_MASK_TEXT}. Send the value itself, or leave it out and save it after the deploy with set_agent_credentials.`);
        }

        // Every member of a team can read what a quote needs, but only a team
        // admin can deploy there, so a member gets the answer before a quote.
        const payer = await readPayingWallet(client, extra.signal);
        payerKind = payer.workspace.kind;
        if (payer.workspace.role === 'member') {
          throw new Error('Only a team admin can deploy an agent in this team, and this connection acts as a team member '
            + 'without admin rights. Nothing was quoted, created or charged. A team admin can deploy it or grant admin '
            + 'rights, or the user can deploy in the personal workspace with a personal project, by its API key or a '
            + 'browser sign-in.');
        }

        // The connectors to choose, checked as Wiro checks them before it charges anything: slugs of active catalog
        // connectors, each once and sorted, as the agent keeps them.
        const connectorsChosen = [...new Set((args.connectors ?? []).map(slug => slug.trim()).filter(Boolean))].sort();
        const malformed = connectorsChosen.filter(slug => !CONNECTOR_SLUG.test(slug));
        if (malformed.length > 0) {
          throw new Error(`Nothing was quoted or deployed: connectors takes catalog slugs such as "gmail", and ${keyList(malformed.map(slug => `"${slug}"`))} ${malformed.length > 1 ? 'are not slugs' : 'is not one'}. list_agent_connectors lists them.`);
        }
        // Counted as Wiro counts them: each connector once.
        if (connectorsChosen.length > MAX_CHOSEN_CONNECTORS) {
          throw new Error(`Nothing was quoted or deployed: connectors takes at most ${MAX_CHOSEN_CONNECTORS} different connectors, and this list names ${connectorsChosen.length}.`);
        }
        if (connectorsChosen.length > 0) {
          const offered = new Set((await listCatalogTitles(client, extra.signal)).map(connector => connector.slug));
          const unknown = connectorsChosen.filter(slug => !offered.has(slug));
          if (unknown.length > 0) {
            throw new Error(`Nothing was quoted or deployed: ${keyList(unknown)} ${unknown.length > 1 ? 'are not connectors' : 'is not a connector'} the catalog offers. Choose from list_agent_connectors. A chat channel such as telegram is not a connector: credentials set it, here or with set_agent_credentials after the deploy.`);
          }
        }

        let quote: Quote;
        let quoteTitles = new Map<string, string>();
        let agentGuid: string | undefined;
        let templateTasks: TemplateCustomSkill[] = [];
        const skillNames = [...new Set(args.skills ?? [])];

        if (templateRef) {
          const detail = toTemplateDetail(
            await readTemplateRow(client, templateRef, requestedCustomSkills.length > 0, extra.signal),
          );
          const price = detail.pricing?.[tier];
          if (!detail.pricing || !price) {
            throw new Error(detail.pricing
              ? `The ${planName(tier)} plan cannot be priced right now, so it cannot be deployed. Try again later.`
              : 'This template cannot be priced right now, so it cannot be deployed. Try again later.');
          }
          agentGuid = detail.guid;
          templateTasks = [...(detail.scheduledTasks ?? []), ...(detail.customInstructions ?? [])];
          quote = {
            kind: 'template',
            template: { guid: detail.guid, slug: detail.slug, title: detail.title },
            title: args.title ?? detail.title,
            tier,
            priceUsd: price.priceUsd,
            includedUsageUsd: price.includedUsageUsd,
            paidFrom: paidFromText(payer),
            pricing: detail.pricing,
            credentialsNeeded: detail.requiredCredentials.map(item => ({ key: item.key, title: item.title })),
            ...(detail.suggestedConnectors?.length ? { connectorsSuggested: detail.suggestedConnectors } : {}),
          };
        } else {
          const found = new Map<string, SkillSummary>();
          const readSkills = async (names: string[]) => {
            const list = requireApiSuccess(
              await client.post<ApiEnvelope & { skills?: unknown }>('/Skills/List', { name_in: names }, extra.signal),
              'The skill list could not be read.',
            );
            for (const skill of (Array.isArray(list.skills) ? list.skills : []).filter(isPlainObject).map(toSkillSummary)) {
              found.set(skill.name, skill);
            }
          };
          if (skillNames.length > 0) {
            // Every name is checked against the registry first, so an unknown
            // skill is refused before anything is deployed or charged.
            await readSkills(skillNames);
            const unknown = skillNames.filter(name => !found.has(name));
            if (unknown.length > 0) {
              throw new Error(`Unknown skill${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Use names from list_agent_skills.`);
            }
            const deprecated = skillNames.filter(name => found.get(name)?.deprecated);
            if (deprecated.length > 0) {
              const titles = new Map([...found.values()].filter(skill => skill.title && skill.title !== skill.name).map(skill => [skill.name, skill.title]));
              throw new Error(`Deprecated skill${deprecated.length > 1 ? 's' : ''}: ${deprecated.map(name => {
                const replacement = found.get(name)?.replacement;
                return replacement ? `${skillLabel(name, titles)} (use ${skillLabel(replacement, titles)})` : skillLabel(name, titles);
              }).join(', ')}.`);
            }
          }
          const preview = requireApiSuccess(
            await client.post<ApiEnvelope & Record<string, unknown>>('/UserAgent/PricingPreview', {
              draft: true,
              skills: skillNames,
              tier,
            }, extra.signal),
            'The price of this build could not be computed.',
          );
          const priceUsd = toNumber(preview.totalPriceUsd);
          // The preview prices the plan it was asked for; an answer for another plan cannot be quoted.
          const pricedPlan = asString(preview.tier);
          if (priceUsd === null || (pricedPlan !== undefined && pricedPlan !== tier)) {
            throw new Error(`The ${planName(tier)} plan of this build could not be priced. Try again later.`);
          }
          const enabled = toStringArray(preview.enabledSkills);
          const build = enabled.length > 0 ? enabled : skillNames;
          // The quoted build includes the skills the named ones depend on, and
          // their credentials are needed too.
          const unread = build.filter(name => !found.has(name));
          if (unread.length > 0) await readSkills(unread);
          quoteTitles = new Map([...found.values()].filter(skill => skill.title && skill.title !== skill.name).map(skill => [skill.name, skill.title]));
          const credentialsNeeded = new Map<string, string>();
          for (const name of build) {
            const skill = found.get(name);
            if (skill?.requiresCredentials && skill.credentialKey && !credentialsNeeded.has(skill.credentialKey)) {
              credentialsNeeded.set(skill.credentialKey, `${skill.title} credentials`);
            }
          }
          // The connectors the build's skills work with; the deploy connects none of them.
          const connectorsSuggested = [...new Set(build.flatMap(name => found.get(name)?.suggestedConnectors ?? []))];
          // A draft preview lists every plan's price at once.
          const pricing = toPlanPricing(preview);
          quote = {
            kind: 'custom',
            title: args.title ?? '',
            tier,
            priceUsd,
            includedUsageUsd: pricing?.[tier]?.includedUsageUsd ?? priceUsd,
            paidFrom: paidFromText(payer),
            ...(pricing ? { pricing } : {}),
            skills: build,
            credentialsNeeded: [...credentialsNeeded].map(([key, title]) => ({ key, title })),
            ...(connectorsSuggested.length > 0 ? { connectorsSuggested } : {}),
          };
        }

        if (connectorsChosen.length > 0) quote.connectorsChosen = connectorsChosen;
        const wallet = quoteWallet(payer);
        if (wallet) quote.wallet = wallet;
        if (payer.workspace.kind === 'team') quote.teamSessionMode = TEAM_CHATS_MODE;
        if (args.chat_setup) quote.chatSetup = args.chat_setup;

        const resolved = resolveDeployCustomSkills(requestedCustomSkills, templateTasks);
        if (resolved.errors.length > 0) {
          throw new Error(`Nothing was deployed. Fix custom_skills:\n\n- ${resolved.errors.join('\n- ')}`);
        }
        const customSkills = resolved.skills;
        if (customSkills.length > 0) {
          quote.customSkills = customSkills.map(skill => ({
            key: skill.key,
            kind: skill.kind,
            ...(skill.interval !== undefined ? { interval: skill.interval } : {}),
            ...(skill.enabled !== undefined ? { enabled: skill.enabled } : {}),
            replacesTemplateEntry: skill.fromTemplate,
          }));
        }
        const approvalPolicy = quoteApprovalPolicy(customSkills);
        if (approvalPolicy) quote.approvalPolicy = approvalPolicy;

        const { credentials, confirm: _confirm, ...repeat } = args;
        const hasCredentials = credentials !== undefined && Object.keys(credentials).length > 0;
        const credentialsNote = hasCredentials ? ' Pass the same credentials again; they are not repeated here.' : '';
        const confirmCall = (reason: string) => ({
          tool: 'deploy_agent',
          arguments: { ...repeat, confirm_charge_usd: quote.priceUsd, confirm: true },
          reason: `${reason}${credentialsNote}`,
        });

        const approved = args.confirm_charge_usd;
        const priceChanged = confirm && approved !== undefined && !sameAmount(quote.priceUsd, approved);
        if (!confirm || approved === undefined || priceChanged) {
          const lead = !confirm
            ? ''
            : priceChanged
              ? `The price changed since the quote: it is now ${formatUsd(quote.priceUsd)}, and the user approved ${formatUsd(approved)}. Nothing was deployed or charged. Show the new price to the user and ask again.\n\n`
              : 'Nothing was deployed: confirm_charge_usd is missing. It is the price the user approved, and it must be sent with confirm: true.\n\n';
          return {
            content: [{
              type: 'text' as const,
              text: `${lead}${quoteText(quote, timeZone, credentials, quoteTitles)}\n\nAsk the user to approve this charge. Then call deploy_agent again with the same arguments plus confirm_charge_usd ${quote.priceUsd} and confirm: true.${credentialsNote}`,
            }],
            structuredContent: {
              stage: 'quote' as const,
              quote,
              ...(priceChanged ? { priceChanged: true } : {}),
              message: priceChanged
                ? 'Nothing was charged. The price changed since the quote; this is the new price of the deployment.'
                : 'Nothing was charged. This is the exact price of the deployment.',
              nextAction: confirmCall('Ask the user to approve this charge first.'),
            },
          };
        }

        const deployBody: Record<string, unknown> = {
          ...(agentGuid ? { agentguid: agentGuid } : { custom: true }),
          title: quote.title,
          tier,
          useprepaid: true,
          ...(args.description ? { description: args.description } : {}),
          ...(args.cover ? { cover: args.cover } : {}),
          ...(args.chat_setup ? { chatsetup: args.chat_setup } : {}),
          ...(timeZone ? { timezone: timeZone } : {}),
          // Only when some are chosen: an agent deploys with none, as before.
          ...(connectorsChosen.length > 0 ? { connectors: connectorsChosen } : {}),
          ...(custom ? { skills: Object.fromEntries(skillNames.map(name => [name, true])) } : {}),
          ...(credentials && Object.keys(credentials).length > 0 ? { credentials } : {}),
          ...(customSkills.length > 0
            ? {
              customskills: customSkills.map(entry => {
                // Every custom build comes with an approval policy, and one set here stays that
                // entry, whose description is fixed from then on. A template without a policy has
                // no such entry, so there it is the user's own, like any other new key.
                const buildPolicy = custom && entry.key === APPROVAL_POLICY_KEY;
                const description = entry.description ?? (buildPolicy ? humanizeCustomSkillKey(entry.key) : undefined);
                return {
                  key: entry.key,
                  ...(entry.value !== undefined ? { value: entry.value } : {}),
                  ...(description !== undefined ? { description } : {}),
                  ...(entry.interval !== undefined ? { interval: entry.interval } : {}),
                  ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
                  // A key the template already has overrides it; any other key is the user's own.
                  _user_created: !entry.fromTemplate && !buildPolicy,
                };
              }),
            }
            : {}),
        };

        deploySent = true;
        const response = await client.post<DeployEnvelope>('/UserAgent/Deploy', deployBody, extra.signal);
        let body: DeployEnvelope;
        try {
          body = requireApiSuccess(response, 'The agent could not be deployed.');
        } catch (error) {
          if (!hasErrorCode(error, 99)) throw error;
          const existingGuid = asString((error as ApiResultError).body.existingUserAgentGuid);
          let existing: AgentDetail | undefined;
          if (existingGuid) {
            try {
              existing = toAgentDetail(await readAgentDetail(client, existingGuid, extra.signal));
            } catch {
              // The guid is still worth reporting when the row cannot be read.
            }
          }
          // An agent the user gave its own title is a new agent, so the text
          // says to wait and repeat the deploy; without a title of its own, the
          // refused deploy counts as a repeat of the existing agent.
          const existingTitle = existing?.title ?? /identical agent \("([^"]*)"\)/.exec((error as ApiResultError).message)?.[1];
          if (quote.kind === 'template' && args.title !== undefined && existingTitle !== undefined && existingTitle !== quote.title) {
            const message = `Wiro refused this as a repeat of a deploy made a moment ago from the same template ("${existingTitle}"). Nothing was created or charged for "${quote.title}". Wait a few seconds, then repeat the call.`;
            return {
              content: [{ type: 'text' as const, text: `## Deploy not made yet\n\n${message}` }],
              structuredContent: {
                stage: 'retry_later' as const,
                quote,
                message,
                nextAction: confirmCall(`Wait a few seconds first. The user already approved this charge, and it was not made.`),
              },
            };
          }
          const unpaid = existing && existing.status === 6 && !existing.subscription;
          const message = 'Wiro refused this as a repeat of a deploy made a moment ago, so nothing new was created '
            + 'or charged. Do not call deploy_agent again for it.'
            + (existingGuid ? ` The existing agent is ${existingGuid}.` : ' Check list_my_agents for the agent that was deployed.')
            + (unpaid
              ? ' It has no paid plan: manage_agent_billing with action subscribe pays for it, or delete_agent removes it.'
              : '');
          return {
            content: [{ type: 'text' as const, text: `## Duplicate deploy\n\n${message}${existing ? `\n\nStatus: ${describeAgentStatus(existing.status)}` : ''}` }],
            structuredContent: {
              stage: 'duplicate' as const,
              quote,
              ...(existing ? { agent: toDeployedAgent(existing) } : {}),
              ...(existingGuid ? { existingAgentGuid: existingGuid } : {}),
              message,
              ...(existingGuid
                ? {
                  nextAction: {
                    tool: 'get_my_agent',
                    arguments: { agent_guid: existingGuid },
                    reason: 'Check the agent that already exists instead of deploying again.',
                  },
                }
                : {}),
            },
          };
        }

        const created = Array.isArray(body.useragents) ? body.useragents.find(isPlainObject) : undefined;
        const createdGuid = created ? asString(created.guid) : undefined;
        if (!created || !createdGuid) {
          throw new Error('Wiro reported a successful deploy but returned no agent. Check list_my_agents before trying again.');
        }
        let row: Record<string, unknown> = created;
        try {
          row = await readAgentDetail(client, createdGuid, extra.signal);
        } catch {
          // The deploy response already describes the new agent.
        }
        const agent = toAgentDetail(row);
        const chargedUsd = toNumber(created.monthlypriceusd) ?? quote.priceUsd;
        const nextStep = nextStepForAgent(agent, DEFAULT_WAIT_SECONDS);
        const savedCustomSkills = deployedCustomSkills(agent, customSkills);
        const defaultTasks = defaultScheduledTasks(agent, quote, customSkills);
        const pausedTasks = pausedScheduledTasks(agent, quote, customSkills);
        const titles = await pausedSkillTitles(client, pausedTasks.map(task => ({ ...task, skillOff: true })), extra.signal);

        return {
          content: [{ type: 'text' as const, text: deployedText(agent, quote, chargedUsd, savedCustomSkills, defaultTasks, pausedTasks, titles) }],
          structuredContent: {
            stage: 'deployed' as const,
            quote,
            agent: toDeployedAgent(agent),
            chargedUsd,
            ...(savedCustomSkills.length > 0 ? { customSkills: savedCustomSkills } : {}),
            ...(defaultTasks.length > 0 ? { defaultScheduledTasks: defaultTasks } : {}),
            ...(pausedTasks.length > 0 ? { pausedScheduledTasks: pausedTasks } : {}),
            message: `Deployed and charged ${formatUsd(chargedUsd)}. The plan renews every 30 days until it is cancelled.`
              + (startsCollaborative(agent) ? ` ${TEAM_CHATS_NOTE}` : '')
              + (defaultTasks.length > 0
                ? ` Scheduled tasks on by default: ${defaultTasks.map(task => taskLabel(task.key)).join(', ')}. ${DEFAULT_TASKS_NOTE}`
                : '')
              + (pausedTasks.length > 0
                ? ` Paused until skills they need are on: ${pausedTasks.map(task => taskLabel(task.key)).join(', ')}.`
                : '')
              + (connectorsChosen.length > 0
                ? ` ${chosenConnectorsText(agent, quote)}`
                : ''),
            ...(nextStep ? { nextAction: nextStep } : {}),
          },
        };
      } catch (error) {
        // A connector chosen at the quote that the catalog no longer offers: Wiro refused it before anything was written.
        if (error instanceof ApiResultError && /^unknown connector: /i.test(error.message.trim())) {
          return errorResult(new Error(`${errorText(error)}\n\nNothing was created or charged: the catalog no longer offers the connectors named above. list_agent_connectors lists the ones it offers; ask for a new quote without them.`));
        }
        if (deploySent && !extra.signal.aborted && outcomeUnknown(error)) {
          return errorResult(new Error(
            `${errorText(error)}\n\nThe deploy request was sent and the answer does not show whether it went through, so the agent may have been created and charged. `
            + 'Check list_my_agents before trying again.',
          ));
        }
        if (isWalletNotRead(error)) {
          return errorResult(new Error(`${errorText(error)}\n\nWiro could not read the balance just now. That is not a low balance, and nothing was created or charged. Try again in a moment by confirming the same quote; if it keeps saying so, get_account shows the wallet.`));
        }
        if (hasErrorCode(error, 104)) {
          return errorResult(new Error(`${errorText(error)}\n\nNothing was created or charged, and it is not a low balance. Offer to try again in a minute by confirming the same quote.`));
        }
        const short = balanceShortfall(error);
        if (short) {
          const team = payerKind === 'team' ? 'select that team in the dashboard first' : payerKind === 'unknown' ? 'for a team project, select that team in the dashboard first' : '';
          return errorResult(new Error(`${errorText(error)}\n\n${shortBalanceNote(short.neededUsd, team, 'Nothing was created or charged.')} `
            + 'Give the user the amounts. Once the user has added them and says yes, confirm the same quote again.'));
        }
        return errorResult(error);
      }
    },
  );
}
