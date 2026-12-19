import { z } from 'zod';
import { WiroApiError } from '../client.js';
import {
  AGENT_NOT_FOUND_TEXT,
  ApiResultError,
  asString,
  isPlainObject,
  requireApiSuccess,
  toNumber,
  truncate,
  unixToIso,
  type ApiEnvelope,
} from './api.js';
import { pollUntil, reportProgress, type ToolCallContext } from './poll.js';
import { quotedSpan } from './quoted-text.js';
import { CHAT_SETUP_MODES, chatSetupLabel, readChatSetupMode } from './agent-setup.js';

// Deployed agents and the agent catalog. Results are rebuilt from an
// allowlist: only states, labels, prices and settings are returned.

export const AGENT_DASHBOARD_URL = 'https://wiro.ai/panel/agents';

export function agentDashboardUrl(guid: string): string {
  return `${AGENT_DASHBOARD_URL}/${encodeURIComponent(guid)}`;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

const STATUS_LABELS = [
  'stopped',
  'stopping',
  'queued',
  'starting',
  'running',
  'error',
  'setup_required',
  'unknown',
] as const;

export const agentStatusLabelSchema = z.enum(STATUS_LABELS);
export type AgentStatusLabel = z.infer<typeof agentStatusLabelSchema>;

const STATUS_TEXT: Record<AgentStatusLabel, string> = {
  stopped: 'Stopped',
  stopping: 'Stopping',
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  error: 'Error',
  setup_required: 'Setup required',
  unknown: 'Unknown',
};

const STATUS_HINT: Record<AgentStatusLabel, string> = {
  stopped: 'It is not running. control_agent with action start starts it.',
  stopping: 'It is shutting down. If a restart was requested it is queued again on its own.',
  queued: 'It is waiting to start. This can take a while.',
  starting: 'It is starting up. If it does not come up within about two minutes it moves to error.',
  running: 'It is live and accepts messages.',
  error: 'The start failed or the agent stopped unexpectedly. control_agent with action start retries, and get_agent_activity with kind logs may show why.',
  setup_required: 'It has no paid plan yet, or required credentials are missing. It does not leave this state on its own.',
  unknown: 'The status could not be read.',
};

export function readAgentStatus(row: Record<string, unknown>): number | null {
  const status = toNumber(row.status);
  return status === null ? null : Math.trunc(status);
}

export function agentStatusLabel(status: number | null | undefined): AgentStatusLabel {
  if (status === null || status === undefined || !Number.isInteger(status)) return 'unknown';
  return status >= 0 && status <= 6 ? STATUS_LABELS[status] : 'unknown';
}

/** "Running (4)" */
export function describeAgentStatus(status: number | null | undefined): string {
  const label = agentStatusLabel(status);
  return status === null || status === undefined
    ? STATUS_TEXT[label]
    : `${STATUS_TEXT[label]} (${status})`;
}

// On a team agent a team admin or the person who deployed it starts, changes
// and pays for it (the organization's owner can also pay for it). Other members
// can read it and message it, so their hints say who can act instead of naming
// a call they cannot make.
const TEAM_AGENT_MANAGERS = 'a team admin or the person who deployed it';
export const MEMBER_SETUP_HELP = `On this team agent, ${TEAM_AGENT_MANAGERS} saves credentials, connects connectors such `
  + 'as Instagram or Google Ads, and pays for the plan.';

const MEMBER_STATUS_HINT: Partial<Record<AgentStatusLabel, string>> = {
  stopped: `It is not running. On this team agent, ${TEAM_AGENT_MANAGERS} can start it.`,
  error: `The start failed or the agent stopped unexpectedly. On this team agent, ${TEAM_AGENT_MANAGERS} can start it again and read its logs.`,
  setup_required: `${STATUS_HINT.setup_required} ${MEMBER_SETUP_HELP}`,
};

/** plainMember: the connection acts as a member of the agent's team without admin rights. */
export function agentStatusHint(status: number | null | undefined, plainMember = false): string {
  const label = agentStatusLabel(status);
  return (plainMember ? MEMBER_STATUS_HINT[label] : undefined) ?? STATUS_HINT[label];
}

/** Stopping, queued and starting move on by themselves; every other status stays until someone acts. */
export function isTransitionalStatus(status: number | null | undefined): boolean {
  return status === 1 || status === 2 || status === 3;
}

// ---------------------------------------------------------------------------
// Prices, plans and AI usage
// ---------------------------------------------------------------------------

/**
 * The plans an agent can have, smallest first. Every plan includes every skill, and each has a fixed monthly
 * price that it also includes as AI usage each month, the same for every template and custom build. After the
 * included usage, the agent uses the Wiro balance of its workspace. The numbers come from Wiro, never from here.
 */
export const AGENT_PLANS = ['starter', 'pro', 'max'] as const;
export type AgentPlan = typeof AGENT_PLANS[number];

const PLAN_NAMES: Record<AgentPlan, string> = { starter: 'Starter', pro: 'Pro', max: 'Max' };

export function asPlan(value: unknown): AgentPlan | undefined {
  return typeof value === 'string' && (AGENT_PLANS as readonly string[]).includes(value) ? value as AgentPlan : undefined;
}

/** A plan as people read it: Starter, Pro or Max. Another value is shown as it is. */
export function planName(plan: string | null | undefined): string {
  const known = asPlan(plan);
  return known ? PLAN_NAMES[known] : (plan ?? '');
}

/** Below 0 when a is a smaller plan than b, 0 for the same plan and above 0 for a larger one. */
export function comparePlans(a: AgentPlan, b: AgentPlan): number {
  return AGENT_PLANS.indexOf(a) - AGENT_PLANS.indexOf(b);
}

export const planPriceSchema = z.object({
  priceUsd: z.number()
    .describe('What the plan costs every 30 days.'),
  includedUsageUsd: z.number()
    .describe('The AI usage the plan includes each month, in USD.'),
});

export type PlanPrice = z.infer<typeof planPriceSchema>;

export const planPricingSchema = z.object({
  starter: planPriceSchema.optional(),
  pro: planPriceSchema.optional(),
  max: planPriceSchema.optional(),
});

export type PlanPricing = z.infer<typeof planPricingSchema>;

/** One plan's price; the AI usage it includes is its own price when Wiro does not name it. */
function toPlanPrice(value: unknown): PlanPrice | null {
  if (!isPlainObject(value)) return null;
  const priceUsd = toNumber(value.priceUsd);
  if (priceUsd === null) return null;
  return { priceUsd, includedUsageUsd: toNumber(value.includedUsageUsd) ?? priceUsd };
}

/**
 * Each plan's price and the AI usage it includes, as an answer lists them, or null when it lists none. source
 * holds the plans as plans ([{ key, priceUsd, includedUsageUsd }]) or, in their older form, as tiers
 * ({ starter: { priceUsd }, ... }).
 */
export function toPlanPricing(source: unknown): PlanPricing | null {
  if (!isPlainObject(source)) return null;
  const pricing: PlanPricing = {};
  for (const entry of Array.isArray(source.plans) ? source.plans.filter(isPlainObject) : []) {
    const plan = asPlan(entry.key);
    const price = toPlanPrice(entry);
    if (plan && price && !pricing[plan]) pricing[plan] = price;
  }
  if (Object.keys(pricing).length === 0 && isPlainObject(source.tiers)) {
    const tiers = source.tiers;
    for (const plan of AGENT_PLANS) {
      const price = toPlanPrice(tiers[plan]);
      if (price) pricing[plan] = price;
    }
  }
  return Object.keys(pricing).length > 0 ? pricing : null;
}

/** A plan's monthly price in a list: whole dollars without cents, such as $5, and other amounts with them. */
export function formatPlanUsd(value: number): string {
  return Number.isInteger(value) ? `$${value}` : `$${value.toFixed(2)}`;
}

/** One plan with its price and the AI usage it includes: "Pro $30 a month, includes $30 of AI usage". */
export function planPriceText(plan: AgentPlan, price: PlanPrice): string {
  return `${PLAN_NAMES[plan]} ${formatPlanUsd(price.priceUsd)} a month, includes ${formatPlanUsd(price.includedUsageUsd)} of AI usage`;
}

/**
 * The plans Wiro lists, smallest first, as one line: "Starter $5 a month, includes $5 of AI usage; Pro $30 a
 * month, includes $30 of AI usage; ...". except leaves one plan out, such as the one a quote is for.
 */
export function planLineText(pricing: PlanPricing, except?: AgentPlan): string {
  return AGENT_PLANS.flatMap(plan => {
    const price = pricing[plan];
    return price && plan !== except ? [planPriceText(plan, price)] : [];
  }).join('; ');
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'unknown';
  return `$${value.toFixed(2)}`;
}

/** A whole count, such as tokens or turns: 50,147. */
export function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'unknown';
  return Math.round(value).toLocaleString('en-US');
}

export function roundUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Without included AI usage left, an agent's new turn needs this much in the Wiro balance. */
export const MIN_RUN_BALANCE_USD = 0.5;

/** What pays for an agent's chat and scheduled tasks, for a sentence such as "every run uses ...". */
export const AGENT_AI_USAGE = 'the agent\'s AI usage (its plan first, then the workspace balance)';

/** The Wiro dashboard page where funds are added to a balance. No tool adds funds. */
export const ADD_FUNDS_URL = 'https://wiro.ai/panel/wallet/deposit/credit-card';

/**
 * What pays an agent plan: one rule for every plan payment, a new plan, a renewal, a move to a larger plan and the
 * automatic renewal alike. The balance's deposits, its store revenue and its coupon credit count, except coupon credit
 * limited to certain models, which pays no plan.
 */
export const PLAN_FUNDS_TEXT = 'A plan payment, the automatic renewal included, counts the balance\'s deposits, store '
  + 'revenue and coupon credit that is not limited to certain models; coupon credit limited to models pays no plan.';

/** Where funds are added, as a sentence. A team agent's balance is its team's wallet. */
export function addFundsText(workspace: 'personal' | 'team'): string {
  return `Funds are added at ${ADD_FUNDS_URL}${workspace === 'team' ? ' (select the agent\'s team in the dashboard first)' : ''}.`;
}

/**
 * What Wiro says is missing from the balance for a plan payment it refused: its neededusd, the amount to add in USD
 * (rounded up to the cent, at least the deposit minimum), or the older "Insufficient wallet balance" answer. A
 * refusal for a paused agent carries agentusage instead, and any other refusal, a 97 that refuses a team member
 * included, is null.
 */
export function balanceShortfall(error: unknown): { neededUsd: number | null } | null {
  if (!(error instanceof ApiResultError)) return null;
  const needed = toNumber(error.body.neededusd);
  if (needed !== null) return { neededUsd: needed > 0 ? needed : null };
  return /insufficient wallet balance/i.test(error.message) ? { neededUsd: null } : null;
}

/** The agent's AI usage a refusal carries (agentusage), when Wiro refused it because the agent is paused. */
export function pausedUsage(body: Record<string, unknown>): AgentUsage | null {
  return isPlainObject(body.agentusage) ? toAgentUsage({ usage: body.agentusage }) : null;
}

/**
 * The words after a plan payment refused for a short balance: what was not done, how much to add, and where.
 * teamHint says which team to select in the dashboard, when one is to be selected.
 */
export function shortBalanceNote(neededUsd: number | null, teamHint: string, nothingDone = 'Nothing was charged.'): string {
  return `${nothingDone} ${PLAN_FUNDS_TEXT} ${neededUsd !== null ? `Add at least ${formatUsd(neededUsd)} to the Wiro balance on wiro.ai. ` : ''}`
    + `Funds are added at ${ADD_FUNDS_URL}${teamHint ? ` (${teamHint})` : ''}.`;
}

// A confirmed charge goes ahead only when a fresh quote still matches the
// amount the user approved; anything else is quoted again.
export const AMOUNT_TOLERANCE_USD = 0.005;

export function sameAmount(quoted: number, approved: number): boolean {
  return Math.abs(quoted - approved) <= AMOUNT_TOLERANCE_USD;
}

export const subscriptionSchema = z.object({
  status: z.string(),
  billing: z.enum(['wallet', 'card']),
  switchingToWallet: z.boolean(),
  amountUsd: z.number().nullable()
    .describe('What the plan costs every 30 days. For a plan that has ended, what a new period costs: the price of its plan today.'),
  periodEndsAt: z.string().optional(),
  renewsOrEndsAt: z.string().optional()
    .describe('For an active plan, when it renews, or ends when atPeriodEnd is ends, as Wiro shows it: periodEndsAt, or the time of the answer once that has passed and the renewal is due (while the balance cannot pay a wallet plan\'s renewal, Wiro tries again for up to a day), never a moment gone by. Absent when Wiro does not send it.'),
  daysRemaining: z.number().nullable(),
  cancelAtPeriodEnd: z.boolean(),
  atPeriodEnd: z.enum(['renews', 'ends', 'unknown']).optional()
    .describe('For an active plan, what happens at periodEndsAt: it renews, it ends, or unknown for a card plan from before agent plans were paid from the Wiro balance only.'),
});

export type AgentSubscription = z.infer<typeof subscriptionSchema>;

/** A moment Wiro answers as an ISO date, such as a plan's renewaldate, written as unixToIso writes one. */
function isoMoment(value: unknown): string | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : Number.NaN;
  return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
}

/**
 * When an active plan renews, or ends when it is set to end, for a sentence: the moment Wiro shows
 * (renewsOrEndsAt), which is never gone by, else, in an answer without it, the period end. The period end itself
 * can be gone by while the plan is active: a wallet plan whose renewal the balance cannot pay stays active while
 * Wiro tries again for up to a day after it.
 */
export function renewalMoment(plan: Pick<AgentSubscription, 'renewsOrEndsAt' | 'periodEndsAt'> | null | undefined): string | undefined {
  return plan?.renewsOrEndsAt ?? plan?.periodEndsAt;
}

/**
 * A renewal Wiro says is due (usage.renewalDue), in its own words: the period has ended, so the moment it shows is
 * the time of the answer, which is not said as a renewal date.
 */
const RENEWAL_DUE_NOW = 'renewal due now (once the balance can pay it, it renews within 15 minutes)';

/**
 * Whether a plan ends with its current period: true when it ends, false when
 * it renews, null when that is not known. A wallet plan says so itself, and a
 * card plan moving to the wallet renews from the Wiro balance, even though its
 * card subscription is set to end with the period. Any other card plan is
 * known only when the row carries its card state (cardEnds).
 */
export function planEndsWithPeriod(subscription: Record<string, unknown>, cardEnds?: unknown): boolean | null {
  if (subscription.pendingdowngrade === 'cancel') return true;
  if (subscription.provider === 'prepaid' || subscription.nextprovider === 'prepaid') return false;
  if (cardEnds === true) return true;
  return cardEnds === false ? false : null;
}

export function toSubscription(value: unknown, cardEnds?: unknown): AgentSubscription | null {
  if (!isPlainObject(value)) return null;
  const provider = asString(value.provider) ?? 'stripe';
  const periodEndsAt = unixToIso(value.currentperiodend);
  const status = asString(value.status) ?? 'expired';
  const ends = planEndsWithPeriod(value, cardEnds);
  // Wiro's renewal date of an active plan: its renewal, or its end, never a moment gone by.
  const renewsOrEndsAt = status === 'active' ? isoMoment(value.renewaldate) : undefined;
  return {
    status,
    billing: provider === 'prepaid' ? 'wallet' : 'card',
    switchingToWallet: provider !== 'prepaid' && value.nextprovider === 'prepaid',
    amountUsd: toNumber(value.amount),
    ...(periodEndsAt ? { periodEndsAt } : {}),
    ...(renewsOrEndsAt ? { renewsOrEndsAt } : {}),
    daysRemaining: toNumber(value.daysremaining),
    // True only when the plan is known to end; atPeriodEnd also tells a plan that renews from an unknown one.
    cancelAtPeriodEnd: ends === true,
    ...(status === 'active' ? { atPeriodEnd: ends === true ? 'ends' as const : ends === false ? 'renews' as const : 'unknown' as const } : {}),
  };
}

/**
 * A card plan from before agent plans were paid from the Wiro balance moves to the balance at its period end, except
 * one whose period ends within 7 days after Wiro's email announcing the move: that one renews once more by card
 * first. A plan already set to move (switchingToWallet) moves at this period end; for any other card plan the answer
 * cannot tell, so what is said of it names the exception.
 */
const CARD_PLAN_ONCE_MORE = 'If this period ends within 7 days after Wiro\'s email announcing the move, it '
  + 'renews once more by card first.';

/** The exception a card plan's text adds, with a leading space; none for a plan already set to move. */
export function cardPlanOnceMoreNote(plan: Pick<AgentSubscription, 'switchingToWallet'> | null | undefined): string {
  return plan?.switchingToWallet ? '' : ` ${CARD_PLAN_ONCE_MORE}`;
}

// The plan statuses Wiro counts as ended. Every other status is a plan that has not ended, a card plan
// whose renewal payment did not go through included, and Wiro starts no second plan beside it.
const ENDED_PLAN_STATUSES: ReadonlySet<string> = new Set(['expired', 'cancelled', 'refunded']);

// A card plan whose renewal payment did not go through: past_due while the card is tried again, unpaid after.
const PAYMENT_FAILED_STATUSES: ReadonlySet<string> = new Set(['past_due', 'unpaid']);

/** Whether a plan with this status has not ended, as Wiro reads it: any status but expired, cancelled and refunded. */
function isLivePlanStatus(status: unknown): boolean {
  return typeof status === 'string' && status.trim() !== '' && !ENDED_PLAN_STATUSES.has(status);
}

/** A plan that has not ended and is not active, such as a card plan whose last payment did not go through. */
export function isUnsettledPlan(plan: Pick<AgentSubscription, 'status'> | null | undefined): boolean {
  return Boolean(plan) && plan?.status !== 'active' && isLivePlanStatus(plan?.status);
}

/** The Wiro balance that pays for an agent's plan: the personal wallet, or the team wallet for a team agent. */
export function planBalanceName(workspace: 'personal' | 'team'): string {
  return workspace === 'team' ? 'the team\'s Wiro balance' : 'your Wiro balance';
}

/**
 * What to do about a plan that has not ended and is not active, such as a card plan from before agent plans were
 * paid from the Wiro balance only, whose last payment did not go through. Wiro starts no new plan beside it, and
 * renews, changes and cancels only an active plan, and no card payment is taken here, so nothing here settles it:
 * once a card plan has ended, a new plan is paid from the balance. lead says what the call could not do, after the
 * plan's state.
 */
export function unsettledPlanText(
  plan: Pick<AgentSubscription, 'status' | 'billing'>,
  agent: { guid: string; workspace: 'personal' | 'team' },
  lead = '',
): string {
  const failed = plan.billing === 'card' && PAYMENT_FAILED_STATUSES.has(plan.status);
  const state = failed
    ? `The last payment for this card plan did not go through (${plan.status}), so the plan has not ended.`
    : `This ${plan.billing === 'card' ? 'card ' : ''}plan is ${plan.status}, so it has not ended.`;
  const fix = plan.billing === 'card'
    ? 'Agent plans are paid from the Wiro balance now, and no card payment is taken here: once this card plan has ended, '
      + `a new plan is paid from ${planBalanceName(agent.workspace)}. The agent's page: ${agentDashboardUrl(agent.guid)}`
    : `It is managed in the Wiro dashboard: ${agentDashboardUrl(agent.guid)}`;
  return [state, lead, fix].filter(Boolean).join(' ');
}

// ---------------------------------------------------------------------------
// AI usage and spending
// ---------------------------------------------------------------------------

/** Wiro keeps some amounts in hundredths of a dollar; this is the same amount in USD. */
export function centsToUsd(value: number): number {
  return Math.round(value * 10_000) / 1_000_000;
}

export const agentUsageSchema = z.object({
  period: z.string().optional()
    .describe('A month tag (YYYY-MM, UTC), such as 2026-11: the month the current plan period started in, when its renewal ran. Not the period itself, which runs from one renewal to the next (resetsAt), so the amounts are not a calendar month\'s.'),
  resetsAt: z.string().optional()
    .describe('When the included AI usage starts again: the plan\'s next renewal.'),
  renewalDue: z.boolean().optional()
    .describe('true while the plan\'s renewal is due: a wallet plan whose period has ended and that Wiro has not renewed yet, so resetsAt reads the time of the answer. Once the balance can pay the renewal, it renews within 15 minutes; Wiro tries again for up to a day after the period end, and after that day the plan ends. Absent when Wiro does not send it.'),
  includedUsd: z.number()
    .describe('The AI usage the plan includes this period, in USD. A plan change inside a period moves it for the time left, so it can differ from renewalUsd.'),
  usedUsd: z.number()
    .describe('The included AI usage used this period.'),
  leftUsd: z.number()
    .describe('The included AI usage left this period.'),
  renewalUsd: z.number().optional()
    .describe('The AI usage each renewal includes.'),
  fromBalanceUsd: z.number().optional()
    .describe('The AI usage paid from the workspace balance this period, after the included usage ran out.'),
  balanceUsd: z.number().optional()
    .describe('What the agent\'s AI usage can draw on now in the Wiro balance that pays after the included usage (the '
      + 'personal wallet, or the team wallet for a team agent): its deposits, store revenue and coupon credit that is '
      + 'not limited to certain models. A coupon limited to certain models never pays an agent\'s AI usage, so this '
      + 'can read less than get_account shows.'),
  wallet: z.enum(['personal', 'team']).optional()
    .describe('Which Wiro balance pays after the included usage.'),
  planBalanceUsd: z.number().optional()
    .describe('What the wallet that pays for the agent can pay a plan with: deposits, store revenue and coupons that can pay a plan; a coupon limited to models does not count. Set where the agent\'s full detail is read, such as get_my_agent; list_my_agents leaves it out.'),
  minBalanceUsd: z.number().optional()
    .describe('Without included usage left, a new turn needs balanceUsd to be at least this much.'),
  paused: z.boolean()
    .describe('Whether the agent takes no new turns now: it has no active plan, its included usage is used up and the balance is under minBalanceUsd, or a spend limit is reached. A turn that is running finishes.'),
  pausedReason: z.enum(['plan', 'balance', 'spendlimit']).optional()
    .describe('Why it is paused: plan (it has no active plan; an agent runs only with one, whatever the balance holds), balance (the included usage is used up and the balance is short) or spendlimit (a spend limit is reached).'),
  extraUsd: z.number().optional()
    .describe('Only in an answer from an older Wiro release: usage bought earlier for this agent that is left.'),
  legacy: z.boolean().optional()
    .describe('true when Wiro answered without these amounts, so they were worked out from its older fields.'),
});

export type AgentUsage = z.infer<typeof agentUsageSchema>;

export const agentSpendSchema = z.object({
  month: z.string().optional()
    .describe('The calendar month (UTC), such as 2026-11.'),
  totalUsd: z.number()
    .describe('What the agent cost this month: its plan, its AI usage paid from the balance and the model runs it started.'),
  planUsd: z.number(),
  aiUsageBalanceUsd: z.number()
    .describe('AI usage paid from the balance.'),
  aiUsagePlanUsd: z.number()
    .describe('AI usage the plan included, already paid with the plan and not in totalUsd.'),
  modelRunsUsd: z.number(),
  fundsAddedUsd: z.number()
    .describe('Funds added to the balance from this agent\'s page. Not spending, so not in totalUsd.'),
});

export type AgentSpend = z.infer<typeof agentSpendSchema>;

/**
 * The agent's AI usage in USD from its row: Wiro's usage object, or, in an answer from an older Wiro release, its
 * credit fields, which count hundredths of a dollar.
 */
export function toAgentUsage(row: Record<string, unknown>): AgentUsage {
  const usage = isPlainObject(row.usage) ? row.usage : null;
  const included = usage ? toNumber(usage.includedusd) : null;
  if (usage && included !== null) {
    const used = toNumber(usage.usedusd) ?? 0;
    const left = toNumber(usage.leftusd) ?? Math.max(0, roundUsd(included - used));
    const period = asString(usage.period);
    const resetsAt = unixToIso(usage.resetsat);
    const renewal = toNumber(usage.renewalusd);
    const fromBalance = toNumber(usage.frombalanceusd);
    const balance = toNumber(usage.balanceusd);
    const wallet = usage.wallet === 'personal' || usage.wallet === 'team' ? usage.wallet : undefined;
    // Only the agent's detail carries it, and null when Wiro could not read it.
    const planBalance = typeof usage.planbalanceusd === 'number' && Number.isFinite(usage.planbalanceusd)
      ? usage.planbalanceusd
      : null;
    const minBalance = toNumber(usage.minbalanceusd);
    const reason = usage.pausedreason === 'plan' || usage.pausedreason === 'balance' || usage.pausedreason === 'spendlimit'
      ? usage.pausedreason
      : undefined;
    return {
      ...(period ? { period } : {}),
      ...(resetsAt ? { resetsAt } : {}),
      ...(typeof usage.renewaldue === 'boolean' ? { renewalDue: usage.renewaldue } : {}),
      includedUsd: included,
      usedUsd: used,
      leftUsd: left,
      ...(renewal !== null ? { renewalUsd: renewal } : {}),
      ...(fromBalance !== null ? { fromBalanceUsd: fromBalance } : {}),
      ...(balance !== null ? { balanceUsd: balance } : {}),
      ...(wallet ? { wallet } : {}),
      ...(planBalance !== null ? { planBalanceUsd: planBalance } : {}),
      ...(minBalance !== null ? { minBalanceUsd: minBalance } : {}),
      paused: usage.paused === true || reason !== undefined,
      ...(reason ? { pausedReason: reason } : {}),
    };
  }
  // An older answer: the plan's part comes first, and what is left beyond it was bought apart from the plan.
  const monthly = Math.max(0, toNumber(row.monthlycredits) ?? 0);
  const used = Math.max(0, toNumber(row.usedcredits) ?? 0);
  const remaining = toNumber(row.remainingcredits);
  const renewal = toNumber(row.renewalcredits);
  const period = asString(row.creditperiod);
  const includedLeft = Math.max(0, monthly - used);
  const extraLeft = remaining !== null ? Math.max(0, remaining - includedLeft) : Math.max(0, toNumber(row.extracredits) ?? 0);
  const active = isPlainObject(row.subscription) && row.subscription.status === 'active';
  return {
    ...(period ? { period } : {}),
    includedUsd: centsToUsd(monthly),
    usedUsd: centsToUsd(Math.min(used, monthly)),
    leftUsd: centsToUsd(includedLeft),
    ...(renewal !== null ? { renewalUsd: centsToUsd(renewal) } : {}),
    paused: active && includedLeft + extraLeft <= 0,
    ...(extraLeft > 0 ? { extraUsd: centsToUsd(extraLeft) } : {}),
    legacy: true,
  };
}

/** What the agent cost this calendar month, or undefined when Wiro does not say. */
export function toAgentSpend(row: Record<string, unknown>): AgentSpend | undefined {
  if (!isPlainObject(row.spend)) return undefined;
  const spend = row.spend;
  const planUsd = toNumber(spend.planusd) ?? 0;
  const aiUsageBalanceUsd = toNumber(spend.aiusagebalanceusd) ?? 0;
  const modelRunsUsd = toNumber(spend.modelrunsusd) ?? 0;
  const month = asString(spend.month);
  return {
    ...(month ? { month } : {}),
    totalUsd: toNumber(spend.totalusd) ?? roundUsd(planUsd + aiUsageBalanceUsd + modelRunsUsd),
    planUsd,
    aiUsageBalanceUsd,
    aiUsagePlanUsd: toNumber(spend.aiusageplanusd) ?? 0,
    modelRunsUsd,
    fundsAddedUsd: toNumber(spend.fundsaddedusd) ?? 0,
  };
}

/** Why a paused agent takes no new turns, as a clause. */
function pausedText(usage: AgentUsage): string {
  if (usage.pausedReason === 'plan') {
    return 'it has no active plan, so it takes no new turns until a plan is paid for: manage_agent_billing with action '
      + 'renew brings back an expired plan, and subscribe starts a new one. Funds alone do not run it';
  }
  if (usage.pausedReason === 'spendlimit') {
    return 'a spend limit is reached, so it takes no new turns until the limit resets or is raised (get_controls shows it)';
  }
  if (usage.pausedReason === 'balance') {
    return `its included usage is used up and the balance is under ${formatUsd(usage.minBalanceUsd ?? MIN_RUN_BALANCE_USD)}, `
      + 'so it takes no new turns until funds are added on wiro.ai or the plan renews';
  }
  return 'it has no AI usage left, so it takes no new turns until its plan renews';
}

/**
 * The name of the agent's AI usage line, as the agent's page titles it: Included AI usage while the plan period
 * includes some, and AI usage when it includes none (no live plan, so the balance paid all of it).
 */
export function aiUsageLabel(usage: Pick<AgentUsage, 'includedUsd'>): string {
  return usage.includedUsd > 0 ? 'Included AI usage' : 'AI usage';
}

/** Whether the period includes nothing because the agent has no active plan, as Wiro says it (pausedReason plan). */
function nothingIncludedWithoutPlan(usage: AgentUsage): boolean {
  return usage.pausedReason === 'plan' && usage.includedUsd <= 0;
}

/**
 * The agent's AI usage this period as said in a line: "$12.40 of $30.00 included; then the workspace balance
 * ($42.10)", or "nothing included (no active plan)" for an agent without one, with what the balance paid so far and
 * why the agent is paused when it is.
 */
export function aiUsageText(usage: AgentUsage): string {
  const renewal = usage.renewalUsd !== undefined && !sameAmount(usage.renewalUsd, usage.includedUsd)
    ? ` (${formatUsd(usage.renewalUsd)} from each renewal)`
    : '';
  const parts = [nothingIncludedWithoutPlan(usage)
    ? 'nothing included (no active plan)'
    : `${formatUsd(usage.usedUsd)} of ${formatUsd(usage.includedUsd)} included${renewal}`];
  if (usage.extraUsd) parts.push(`${formatUsd(usage.extraUsd)} bought earlier left`);
  if (!usage.legacy) {
    const amounts = [
      ...(usage.balanceUsd !== undefined ? [formatUsd(usage.balanceUsd)] : []),
      ...(usage.planBalanceUsd !== undefined ? [`${formatUsd(usage.planBalanceUsd)} of it can pay a plan`] : []),
    ];
    parts.push(`then the workspace balance${amounts.length > 0 ? ` (${amounts.join('; ')})` : ''}`);
  }
  if (usage.fromBalanceUsd) parts.push(`${formatUsd(usage.fromBalanceUsd)} paid from the balance so far`);
  return `${parts.join('; ')}${usage.paused ? `. Paused: ${pausedText(usage)}` : ''}`;
}

/**
 * The agent's AI usage in a list row: "AI usage $12.40 of $30.00 included, balance $42.10, paused (balance short)",
 * or "no AI usage included, balance $42.10, paused (no active plan)" for an agent without a plan.
 */
export function aiUsageShortText(usage: AgentUsage): string {
  const reason = usage.pausedReason === 'plan'
    ? 'no active plan'
    : usage.pausedReason === 'spendlimit' ? 'spend limit reached' : usage.pausedReason === 'balance' ? 'balance short' : 'no usage left';
  return (nothingIncludedWithoutPlan(usage)
    ? 'no AI usage included'
    : `AI usage ${formatUsd(usage.usedUsd)} of ${formatUsd(usage.includedUsd)} included`)
    + `${usage.extraUsd ? `, ${formatUsd(usage.extraUsd)} bought earlier left` : ''}`
    + `${usage.balanceUsd !== undefined ? `, balance ${formatUsd(usage.balanceUsd)}` : ''}`
    + `${usage.paused ? `, paused (${reason})` : ''}`;
}

/** What the agent cost this month as said in a line: "$33.20 (plan $30.00, model runs $3.20); ...". */
export function spendText(spend: AgentSpend): string {
  const parts = [
    ...(spend.planUsd > 0 ? [`plan ${formatUsd(spend.planUsd)}`] : []),
    ...(spend.aiUsageBalanceUsd > 0 ? [`AI usage from the balance ${formatUsd(spend.aiUsageBalanceUsd)}`] : []),
    ...(spend.modelRunsUsd > 0 ? [`model runs ${formatUsd(spend.modelRunsUsd)}`] : []),
  ];
  return [
    `${formatUsd(spend.totalUsd)}${parts.length > 0 ? ` (${parts.join(', ')})` : ''}`,
    ...(spend.aiUsagePlanUsd > 0 ? [`its plan covered ${formatUsd(spend.aiUsagePlanUsd)} of AI usage`] : []),
    ...(spend.fundsAddedUsd > 0 ? [`funds added from its page ${formatUsd(spend.fundsAddedUsd)}`] : []),
  ].join('; ');
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  '&nbsp;': ' ',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': '\'',
  '&amp;': '&',
};

/** Plain text from catalog HTML. Links keep their target so setup steps stay usable. */
export function htmlToText(value: unknown, maxLength?: number): string {
  const html = asString(value);
  if (!html) return '';
  const text = html
    .replace(/<a\b[^>]*?href\s*=\s*"([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_match, href: string, inner: string) => {
      const label = inner.replace(/<[^>]*>/g, '').trim();
      if (!/^https?:\/\//i.test(href) || label.includes(href)) return label;
      return label ? `${label} (${href})` : href;
    })
    .replace(/<\s*br\s*\/?\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<\/(p|li|div|ol|ul|h[1-6])\s*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;|&lt;|&gt;|&quot;|&#39;|&amp;/g, entity => ENTITIES[entity] ?? entity)
    .split('\n')
    .map(line => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n');
  return maxLength ? truncate(text, maxLength) : text;
}

export function toStringArray(value: unknown): string[] {
  let list: unknown = value;
  if (typeof value === 'string') {
    try {
      list = JSON.parse(value);
    } catch {
      return value.split(',').map(item => item.trim()).filter(Boolean);
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((item: unknown) => (isPlainObject(item) ? asString(item.name) : asString(item)))
    .filter((item): item is string => typeof item === 'string' && item.length > 0);
}

// ---------------------------------------------------------------------------
// Credentials, channels and tasks of a deployed agent
// ---------------------------------------------------------------------------

export const credentialStatusSchema = z.object({
  key: z.string(),
  title: z.string(),
  optional: z.boolean(),
  connected: z.boolean(),
  filled: z.boolean(),
  requiredMissing: z.boolean(),
});

export type CredentialStatus = z.infer<typeof credentialStatusSchema>;

/** The state of each credential: whether it is filled, connected or missing. */
export function summarizeCredentials(credentials: unknown, skipKeys: Set<string> = new Set()): CredentialStatus[] {
  if (!isPlainObject(credentials)) return [];
  const statuses: CredentialStatus[] = [];
  for (const [key, group] of Object.entries(credentials)) {
    if (key.startsWith('_') || skipKeys.has(key) || !isPlainObject(group)) continue;
    const schema = isPlainObject(group._schema) ? group._schema : {};
    statuses.push({
      key,
      title: asString(schema.title) ?? key,
      optional: group.optional === true,
      connected: group._connected === true,
      filled: group._filled === true,
      requiredMissing: group._required_missing === true,
    });
  }
  return statuses;
}

export const channelStatusSchema = z.object({
  id: z.string(),
  title: z.string(),
  credentialKey: z.string(),
  enabled: z.boolean(),
  configured: z.boolean(),
  missingFields: z.array(z.string()),
});

export type ChannelStatus = z.infer<typeof channelStatusSchema>;

export function summarizeChannels(value: unknown): ChannelStatus[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isPlainObject).map(channel => {
    const id = asString(channel.id) ?? '';
    return {
      id,
      title: asString(channel.title) ?? id,
      credentialKey: asString(channel.credentialkey) ?? id,
      enabled: channel.enabled === true,
      configured: channel.configured === true,
      missingFields: toStringArray(channel.missingfields),
    };
  });
}

/** The titles of the skills that are on, from Detail's skillsmeta. */
export function activeSkillTitles(row: Record<string, unknown>): Map<string, string> {
  const meta = isPlainObject(row.skillsmeta) ? row.skillsmeta : {};
  return new Map(Object.entries(meta).flatMap(([name, value]) => {
    const title = isPlainObject(value) ? asString(value.title) : undefined;
    return title && title !== name ? [[name, title] as [string, string]] : [];
  }));
}

/** Lists of skill names, such as the skills a paused task waits for: [["a"], ["b", "c"]]. Empty lists and non-names are dropped. */
export function toSkillGroups(value: unknown): string[][] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(Array.isArray)
    .map(group => group.map(name => asString(name)).filter((name): name is string => !!name))
    .filter(group => group.length > 0);
}

/** The scheduled task a custom build starts with. It runs only once its text has been written. */
export const STARTER_TASK_KEY = 'cs-cron-my-scheduled-task';

export const agentTaskSchema = z.object({
  key: z.string(),
  description: z.string().optional(),
  enabled: z.boolean(),
  notWritten: z.boolean().optional()
    .describe('The starter task whose text was never written. It does not run, even when it shows on, until its text is saved with manage_agent_custom_skill.'),
  editable: z.boolean().optional()
    .describe('false: a scheduled task that comes with the agent\'s template. The agent runs the template\'s text, which cannot be changed; its schedule and on/off state can.'),
  ownerSkills: z.array(z.string()).optional()
    .describe('The skills that bring this task.'),
  skillOff: z.boolean().optional()
    .describe('The task is paused because the skills it needs are off: it does not run, even when it shows on, until one skill from each list in offSkills is turned on with apply_agent_skills. Its own on/off state, text and schedule stay as they are.'),
  offSkills: z.array(z.array(z.string())).optional()
    .describe('While skillOff is true, the skills that end the pause, as lists: turn on one skill from each list. The task then runs while the services it needs are connected.'),
  interval: z.string().nullable().optional(),
  source: z.enum(['template', 'skill', 'user']).optional(),
  instructions: z.string().optional(),
  instructionsTruncated: z.boolean().optional(),
});

export type AgentTask = z.infer<typeof agentTaskSchema>;

const TASK_SOURCES: Record<string, AgentTask['source']> = {
  'preset-strategy': 'template',
  'skill-bundle': 'skill',
  'user-created': 'user',
};

/** Custom instructions and scheduled tasks, with the instruction text cut short. */
export function summarizeTasks(value: unknown, maxInstructionLength = 300, options: { deployed?: boolean } = {}): AgentTask[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isPlainObject).map(task => {
    const description = asString(task.description);
    const interval = asString(task.interval) ?? asString(task.intervalexpr);
    const instructions = asString(task.value) ?? '';
    const shortened = truncate(instructions, maxInstructionLength);
    const source = TASK_SOURCES[asString(task._source) ?? ''];
    const ownerSkills = toStringArray(task._owner_skills);
    const offSkills = toSkillGroups(task._off_skills);
    return {
      key: asString(task.key) ?? '',
      ...(description ? { description } : {}),
      enabled: task.enabled !== false,
      ...(asString(task.key) === STARTER_TASK_KEY && task._edited === false ? { notWritten: true } : {}),
      // On a deployed agent, Wiro marks a scheduled task whose text its template owns as not editable. A template's
      // own list means something else by the flag, so it is read only there.
      ...(options.deployed && asString(task.key)?.startsWith('cs-cron-') && task._editable === false ? { editable: false } : {}),
      ...(ownerSkills.length > 0 ? { ownerSkills } : {}),
      ...(task._skill_off === true ? { skillOff: true } : {}),
      ...(offSkills.length > 0 ? { offSkills } : {}),
      ...(interval !== undefined ? { interval: interval || null } : {}),
      ...(source ? { source } : {}),
      ...(shortened ? { instructions: shortened } : {}),
      ...(instructions.length > maxInstructionLength ? { instructionsTruncated: true } : {}),
    };
  });
}

// ---------------------------------------------------------------------------
// Deployed agent views
// ---------------------------------------------------------------------------

const agentTemplateRefSchema = z.object({
  custom: z.boolean(),
  guid: z.string().optional(),
  slug: z.string().optional(),
  title: z.string().optional(),
});

const modelSettingsSchema = z.object({
  chat: z.string().nullable(),
  cron: z.string().nullable(),
  voicePrep: z.string().nullable(),
  voicePostcall: z.string().nullable(),
});

const selectableModelSchema = z.object({
  slug: z.string(),
  label: z.string().optional(),
  inputUsdPer1M: z.number().optional()
    .describe('What 1M input tokens cost, in USD.'),
  outputUsdPer1M: z.number().optional()
    .describe('What 1M output tokens cost, in USD.'),
});

type SelectableModel = z.infer<typeof selectableModelSchema>;

export const agentSummarySchema = z.object({
  guid: z.string(),
  title: z.string(),
  status: z.number().int().nullable(),
  statusLabel: agentStatusLabelSchema,
  setupRequired: z.boolean()
    .describe('Whether the agent waits for setup. list_my_agents goes by the status (6). get_my_agent also checks each required credential and names what is missing.'),
  workspace: z.enum(['personal', 'team']),
  template: agentTemplateRefSchema,
  tier: z.string().optional()
    .describe('The agent\'s plan: starter, pro or max.'),
  nextPlan: z.string().nullable().optional()
    .describe('The plan the agent moves to at its next renewal, when a move is set: another plan, or its own plan at today\'s price. null when none is set; left out when Wiro does not say.'),
  monthlyPriceUsd: z.number().nullable(),
  usage: agentUsageSchema
    .describe('The agent\'s AI usage this period in USD: what its plan includes, used and left, then the Wiro balance that pays after it.'),
  spend: agentSpendSchema.optional()
    .describe('What the agent cost this calendar month. Left out when Wiro does not say.'),
  subscription: subscriptionSchema.nullable(),
  timezone: z.string().nullable().optional(),
  teamSessionMode: z.string().optional(),
  skills: z.array(z.string()),
  chosenConnectors: z.array(z.string()).optional()
    .describe('The connectors chosen for the agent when it was built (the Connectors step of the build page on wiro.ai, or deploy_agent with connectors), by slug. Choosing connects nothing: connect_agent_connector connects each one, and get_my_agent shows which are connected. Left out when Wiro does not say.'),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
  lastActivityAt: z.string().optional()
    .describe('When the agent\'s newest message was written, on any channel, scheduled runs included. Left out when it has none.'),
});

export type AgentSummary = z.infer<typeof agentSummarySchema>;

export const agentDetailSchema = agentSummarySchema.extend({
  description: z.string().optional(),
  cover: z.string().optional(),
  categories: z.array(z.string()),
  pricing: planPricingSchema.nullable()
    .describe('Each plan\'s price and the AI usage it includes, the same for every agent. null when Wiro could not list them.'),
  models: modelSettingsSchema.optional(),
  selectableModels: z.array(selectableModelSchema).optional(),
  enabledCommands: z.array(z.string()).nullable(),
  chatSetup: z.enum(CHAT_SETUP_MODES).optional()
    .describe('Setup from chat: where the agent may propose setup changes that a person then approves. off, webchat '
      + '(the Wiro web chat only) or all (also messages sent with an API key). Left out when Wiro does not report it.'),
  credentials: z.array(credentialStatusSchema),
  missingCredentials: z.array(z.object({ key: z.string(), title: z.string() })),
  channels: z.array(channelStatusSchema),
  scheduledTasks: z.array(agentTaskSchema),
  customInstructions: z.array(agentTaskSchema),
  queuedAt: z.string().optional(),
  startedAt: z.string().optional(),
  runningAt: z.string().optional(),
  stoppedAt: z.string().optional(),
  erroredAt: z.string().optional(),
  dashboardUrl: z.string(),
});

export type AgentDetail = z.infer<typeof agentDetailSchema>;

/** The part of a new agent that matters right after deploying it. */
export const deployedAgentSchema = agentSummarySchema.extend({
  chatSetup: agentDetailSchema.shape.chatSetup,
  missingCredentials: agentDetailSchema.shape.missingCredentials,
  channels: agentDetailSchema.shape.channels,
  dashboardUrl: z.string(),
});

export type DeployedAgent = z.infer<typeof deployedAgentSchema>;

export function toDeployedAgent(agent: AgentDetail): DeployedAgent {
  // Object schemas drop the keys they do not declare.
  return deployedAgentSchema.parse(agent);
}

function templateRef(row: Record<string, unknown>): AgentSummary['template'] {
  const agent = isPlainObject(row.agent) ? row.agent : {};
  const guid = asString(agent.guid) ?? asString(row.agentguid);
  if (agent.custom === true || !guid) return { custom: true };
  const slug = asString(agent.slug);
  const title = asString(agent.title);
  return {
    custom: false,
    guid,
    ...(slug ? { slug } : {}),
    ...(title ? { title } : {}),
  };
}

function timestamps<K extends string>(row: Record<string, unknown>, map: Record<K, string>): Partial<Record<K, string>> {
  const out: Partial<Record<K, string>> = {};
  for (const [key, column] of Object.entries(map) as Array<[K, string]>) {
    const iso = unixToIso(row[column]);
    if (iso) out[key] = iso;
  }
  return out;
}

/**
 * The plan a move is set for at the next renewal: null when none is set, undefined when Wiro does not say.
 * It can be the agent's own plan, which then renews at that plan's price today.
 */
export function readNextPlan(row: Record<string, unknown>): AgentPlan | null | undefined {
  const value = row.nextplan !== undefined ? row.nextplan : row.nextPlan;
  if (value === null || value === '') return null;
  return asPlan(value);
}

/** The plans' prices on an agent row (its agent's plans), or null when it lists none. */
export function rowPlanPricing(row: Record<string, unknown>): PlanPricing | null {
  return toPlanPricing(row.agent);
}

/**
 * The plan as it is shown. A plan that has ended costs a whole new period at the price its plan has today,
 * not the amount of its last period, so that is its one price. Without the plans' prices on the row, the
 * agent's monthly price stands in for it. A plan that has not ended, such as a card plan whose last payment
 * did not go through, keeps its own amount.
 */
function planOf(row: Record<string, unknown>): AgentSubscription | null {
  const plan = toSubscription(row.subscription, row.stripecancelatperiodend);
  if (!plan || isLivePlanStatus(plan.status)) return plan;
  const key = readNextPlan(row) ?? asPlan(row.tier);
  const today = key ? rowPlanPricing(row)?.[key]?.priceUsd : undefined;
  const own = toNumber(row.monthlypriceusd);
  const price = today ?? (own !== null && own > 0 ? own : null);
  return price !== null ? { ...plan, amountUsd: price } : plan;
}

/**
 * The connectors chosen when the agent was built (Wiro's suggestedconnectors: a list, or its JSON text), sorted and
 * each once. undefined when the row does not say, as a Wiro from before they were kept answers.
 */
export function readChosenConnectors(row: Record<string, unknown>): string[] | undefined {
  if (!Object.hasOwn(row, 'suggestedconnectors')) return undefined;
  let value = row.suggestedconnectors;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((slug): slug is string => typeof slug === 'string').map(slug => slug.trim()).filter(Boolean))].sort();
}

/** The compact row used by list_my_agents. */
export function toAgentSummary(row: Record<string, unknown>): AgentSummary {
  const status = readAgentStatus(row);
  const tier = asString(row.tier);
  const nextPlan = readNextPlan(row);
  const timezone = row.timezone === null ? null : asString(row.timezone);
  const sessionMode = asString(row.teamsessionmode);
  const spend = toAgentSpend(row);
  const chosenConnectors = readChosenConnectors(row);
  return {
    guid: asString(row.guid) ?? '',
    title: asString(row.title) ?? '',
    status,
    statusLabel: agentStatusLabel(status),
    setupRequired: row.setuprequired === true || status === 6,
    workspace: row.teamguid ? 'team' : 'personal',
    template: templateRef(row),
    ...(tier ? { tier } : {}),
    ...(nextPlan !== undefined ? { nextPlan } : {}),
    monthlyPriceUsd: toNumber(row.monthlypriceusd),
    usage: toAgentUsage(row),
    ...(spend ? { spend } : {}),
    subscription: planOf(row),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(sessionMode ? { teamSessionMode: sessionMode } : {}),
    skills: toStringArray(row.skills ?? row.enabledSkills),
    ...(chosenConnectors !== undefined ? { chosenConnectors } : {}),
    ...timestamps(row, { createdAt: 'createdat', updatedAt: 'updatedat', lastActivityAt: 'lastactivityat' }),
  };
}

/**
 * The models an agent can switch to, with what 1M input and output tokens cost in USD when Wiro lists it. Wiro
 * lists the rates in hundredths of a dollar.
 */
function selectableModels(tokenRates: unknown): SelectableModel[] {
  if (!isPlainObject(tokenRates) || !isPlainObject(tokenRates.models)) return [];
  return Object.entries(tokenRates.models)
    .filter(([, meta]) => isPlainObject(meta) && meta.selectable === true)
    .map(([slug, meta]) => {
      const rates = meta as Record<string, unknown>;
      const label = asString(rates.label);
      const input = toNumber(rates.input_per_1m);
      const output = toNumber(rates.output_per_1m);
      return {
        slug,
        ...(label ? { label } : {}),
        ...(input !== null ? { inputUsdPer1M: centsToUsd(input) } : {}),
        ...(output !== null ? { outputUsdPer1M: centsToUsd(output) } : {}),
      };
    });
}

/** Slugs a deployed agent may switch its chat, cron or voice model to. */
export function selectableModelSlugs(row: Record<string, unknown>): Set<string> {
  return new Set(selectableModels(row.tokenRates).map(model => model.slug));
}

/**
 * The keys of the credentials an agent's setup waits for: a credential with a
 * required field empty, or a required credential that holds no value yet. A custom build's setup waits only for
 * the main credential of each active skill, which skillsmeta lists. Its chat
 * channels are never among them.
 */
export function credentialKeysSetupWaitsFor(row: Record<string, unknown>): Set<string> {
  const channelKeys = new Set(summarizeChannels(row.communicationChannels).map(channel => channel.credentialKey));
  const activeKeys = templateRef(row).custom && isPlainObject(row.skillsmeta)
    ? new Set(Object.values(row.skillsmeta).filter(isPlainObject)
      .filter(meta => meta.requires_credentials === true)
      .map(meta => asString(meta.credential_key))
      .filter((key): key is string => Boolean(key)))
    : null;
  return new Set(summarizeCredentials(row.credentials, channelKeys)
    // A required credential whose fields are all optional has no empty required
    // field to show, and the setup still waits until it holds a value.
    .filter(credential => credential.requiredMissing
      || (!credential.optional && !credential.connected && row.setuprequired === true && !credential.filled))
    .filter(credential => !activeKeys || activeKeys.has(credential.key))
    // A group with no optional flag has no template row and no skill behind it, only saved values left over.
    .filter((credential) => {
      const group = isPlainObject(row.credentials) ? row.credentials[credential.key] : undefined;
      return isPlainObject(group) && typeof group.optional === 'boolean';
    })
    .map(credential => credential.key));
}

/**
 * The full view of one deployed agent (Detail, Deploy and Update rows): its
 * status, plan, prices, AI usage and settings, and the state of each
 * credential and channel.
 */
export function toAgentDetail(row: Record<string, unknown>): AgentDetail {
  const summary = toAgentSummary(row);
  const agent = isPlainObject(row.agent) ? row.agent : {};
  const channels = summarizeChannels(row.communicationChannels);
  const channelKeys = new Set(channels.map(channel => channel.credentialKey));
  // A credential is required and missing exactly when the setup waits for it, so its row and the setup line agree.
  const setupWaitsFor = credentialKeysSetupWaitsFor(row);
  const credentials = summarizeCredentials(row.credentials, channelKeys)
    .map(credential => ({ ...credential, requiredMissing: setupWaitsFor.has(credential.key) }));
  const description = asString(row.description);
  const cover = asString(row.cover) || asString(agent.cover);
  const agentModel = isPlainObject(row.agentModel) ? row.agentModel : undefined;
  const models = selectableModels(row.tokenRates);
  const chatSetup = readChatSetupMode(row.chatSetup);

  return {
    ...summary,
    ...(description ? { description: truncate(description, 2_000) } : {}),
    ...(cover ? { cover } : {}),
    categories: toStringArray(row.categories),
    pricing: toPlanPricing(agent),
    ...(agentModel
      ? {
        models: {
          chat: asString(agentModel.chatModel) ?? null,
          cron: asString(agentModel.cronModel) ?? null,
          voicePrep: asString(agentModel.voicePrepModel) ?? null,
          voicePostcall: asString(agentModel.voicePostcallModel) ?? null,
        },
      }
      : {}),
    ...(models.length > 0 ? { selectableModels: models } : {}),
    enabledCommands: Array.isArray(row.enabledCommands) ? toStringArray(row.enabledCommands) : null,
    ...(chatSetup ? { chatSetup } : {}),
    credentials,
    missingCredentials: credentials
      .filter(credential => credential.requiredMissing)
      .map(({ key, title }) => ({ key, title })),
    channels,
    scheduledTasks: summarizeTasks(row.scheduledskills, undefined, { deployed: true }),
    customInstructions: summarizeTasks(row.customskills, undefined, { deployed: true }),
    ...timestamps(row, {
      queuedAt: 'queuedat',
      startedAt: 'startedat',
      runningAt: 'runningat',
      stoppedAt: 'stopdat',
      erroredAt: 'errordat',
    }),
    dashboardUrl: agentDashboardUrl(summary.guid),
  };
}

export function formatSubscriptionLine(subscription: AgentSubscription | null, plainMember = false, renewalDue = false): string {
  if (!subscription) {
    return plainMember
      ? 'No plan. On this team agent, a team admin, the organization\'s owner or the person who deployed it can start one.'
      : 'No plan. manage_agent_billing with action subscribe starts one.';
  }
  const parts = [`${subscription.status}, billed ${subscription.billing === 'wallet' ? 'from the wallet' : 'by card'}`];
  if (subscription.amountUsd !== null) {
    parts.push(subscription.status === 'expired'
      ? `a new period costs ${formatUsd(subscription.amountUsd)} per 30 days`
      : `${formatUsd(subscription.amountUsd)} per 30 days`);
  }
  if (isUnsettledPlan(subscription)) {
    // It has not ended, so no period is said to have ended; a payment that did not go through is named.
    if (subscription.billing === 'card' && PAYMENT_FAILED_STATUSES.has(subscription.status)) {
      parts.push('its last payment did not go through');
    }
  } else if (subscription.periodEndsAt) {
    const atPeriodEnd = subscription.atPeriodEnd ?? (subscription.cancelAtPeriodEnd ? 'ends' : 'renews');
    // An active plan's renewal or end as Wiro shows it, which its period end is not once a renewal is due.
    const at = renewalMoment(subscription);
    if (subscription.status !== 'active') {
      parts.push(`period ended ${subscription.periodEndsAt}`);
    } else if (atPeriodEnd === 'ends') {
      parts.push(`cancelled, ends after ${at}`);
    } else if (atPeriodEnd === 'renews') {
      parts.push(renewalDue ? RENEWAL_DUE_NOW : `renews after ${at}`);
    } else {
      // Whether this card plan renews is not known here.
      parts.push(`paid through ${at}`);
    }
  }
  if (subscription.switchingToWallet) parts.push('moves to the Wiro balance at period end');
  return parts.join(', ');
}

/**
 * An agent starts only with an active plan. An answer from an older Wiro release can still show usage bought
 * earlier, on which an agent without a plan starts too.
 */
export function startNeedsPlan(agent: Pick<AgentSummary, 'subscription' | 'usage'>): boolean {
  return agent.subscription?.status !== 'active' && (agent.usage.extraUsd ?? 0) <= 0;
}

/**
 * renew brings back an expired plan, a card plan's included, from the Wiro balance; any other agent without an
 * active plan takes a new one. A plan that has not ended, such as a card plan whose last payment did not go
 * through, takes neither: null.
 */
function planActionForStart(agent: Pick<AgentSummary, 'subscription'>): 'renew' | 'subscribe' | null {
  if (isUnsettledPlan(agent.subscription)) return null;
  return agent.subscription?.status === 'expired' ? 'renew' : 'subscribe';
}

const NO_PLAN_TO_START = 'It has no active plan, so it cannot start.';

function noPlanStartHint(agent: Pick<AgentSummary, 'guid' | 'workspace' | 'subscription'>): string {
  if (agent.subscription && isUnsettledPlan(agent.subscription)) {
    return unsettledPlanText(agent.subscription, agent, 'The agent cannot start until the plan is active again.');
  }
  return `${NO_PLAN_TO_START} `
    + (planActionForStart(agent) === 'renew'
      ? 'Its plan has expired; manage_agent_billing with action renew restarts it, paid from the Wiro balance.'
      : 'manage_agent_billing with action subscribe pays for a plan and starts the agent.');
}

/** An agent's title inside a line of this server's own text: on one line, in a code span it cannot close. */
export function agentTitleSpan(title: string): string {
  return title.trim() ? quotedSpan(title) : 'Untitled agent';
}

/**
 * The move set for the next renewal, as a clause after the plan: "moves to Starter from the renewal after
 * <date>", or for the agent's own plan "from the renewal after <date> it is billed at today's Starter
 * price". Empty when none is set, or when the plan ends with its period instead of renewing. While the renewal is
 * due, it starts from the renewal due now.
 */
export function nextPlanText(agent: Pick<AgentSummary, 'tier' | 'nextPlan' | 'subscription' | 'usage'>): string {
  const next = agent.nextPlan;
  const subscription = agent.subscription;
  if (!next || subscription?.status !== 'active' || subscription.atPeriodEnd === 'ends') return '';
  const at = renewalMoment(subscription);
  const when = agent.usage.renewalDue ? 'the renewal due now' : at ? `the renewal after ${at}` : 'the next renewal';
  return next === agent.tier
    ? `from ${when} it is billed at today's ${planName(next)} price`
    : `moves to ${planName(next)} from ${when}`;
}

/** The plan by name, with the move set for its next renewal: "Max, moves to Starter from the renewal after ...". */
export function planSummaryText(agent: Pick<AgentSummary, 'tier' | 'nextPlan' | 'subscription' | 'usage'>): string {
  const next = nextPlanText(agent);
  return `${agent.tier ? planName(agent.tier) : 'no plan'}${next ? `, ${next}` : ''}`;
}

export function formatAgentSummaryLines(agent: AgentSummary, plainMember = false): string[] {
  const template = agent.template.custom
    ? 'custom build'
    : `template ${agent.template.title ?? agent.template.slug ?? agent.template.guid}`;
  const hint = !plainMember && (agent.status === 0 || agent.status === 5) && startNeedsPlan(agent)
    ? `${agent.status === 5 ? 'The start failed or the agent stopped unexpectedly.' : 'It is not running.'} ${noPlanStartHint(agent)}`
    : agent.status === 4 && agent.usage.paused
      ? `It is running, but paused: it takes no new turns now (see ${aiUsageLabel(agent.usage)}).`
      : agentStatusHint(agent.status, plainMember);
  const next = nextPlanText(agent);
  return [
    `**Agent:** ${agentTitleSpan(agent.title)} (\`${agent.guid}\`), ${template}, ${agent.workspace} workspace`,
    `**Status:** ${describeAgentStatus(agent.status)}. ${hint}`,
    `**Plan:** ${agent.tier ? planName(agent.tier) : 'no plan'}; ${formatSubscriptionLine(agent.subscription, plainMember, agent.usage.renewalDue)}${next ? `; ${next}` : ''}`,
    `**${aiUsageLabel(agent.usage)}:** ${aiUsageText(agent.usage)}`,
    ...(agent.spend ? [`**Spent this month:** ${spendText(agent.spend)}`] : []),
  ];
}

/** Where an entry the list shortens is read in full. */
function shortenedNote(key: string): string {
  return ` (its text is long; get_my_agent with entry "${key}" shows it in full)`;
}

/** Names inside a sentence: a, b and c. */
export function nameList(names: readonly string[], word: 'and' | 'or'): string {
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} ${word} ${names[names.length - 1]}` : names.join('');
}

// The words of skill, task and credential keys that a capital first letter gets wrong, written as the
// catalog titles write them, and the acronyms written in capitals. The dashboard makes the names it builds
// from keys with the same list. Only whole words match: roasit stays Roasit.
const KEY_WORDS: Readonly<Record<string, string>> = {
  api: 'API',
  cpc: 'CPC',
  cpm: 'CPM',
  crm: 'CRM',
  csv: 'CSV',
  ctr: 'CTR',
  ga4: 'GA4',
  kpi: 'KPI',
  pdf: 'PDF',
  roas: 'ROAS',
  roi: 'ROI',
  rss: 'RSS',
  seo: 'SEO',
  sms: 'SMS',
  ugc: 'UGC',
  url: 'URL',
  aimodels: 'AI Models',
  appstore: 'App Store',
  facebookpage: 'Facebook Page',
  googleads: 'Google Ads',
  googleplay: 'Google Play',
  hubspot: 'HubSpot',
  linkedin: 'LinkedIn',
  metaads: 'Meta Ads',
  sendgrid: 'SendGrid',
  tiktok: 'TikTok',
  tiktokads: 'TikTok Ads',
  twitterx: 'Twitter / X',
  whatsapp: 'WhatsApp',
  woocommerce: 'WooCommerce',
  wordpress: 'WordPress',
  youtube: 'YouTube',
  ad: 'Ad',
};

// English words of two letters that keep a capital first letter only; any other word of one or two
// letters is an abbreviation and is written in capitals.
const TITLE_CASE_2L = new Set(['my', 'us', 'we', 'me', 'he', 'an', 'at', 'in', 'on', 'of', 'to', 'by', 'do', 'go', 'if', 'is', 'it', 'no', 'or', 'so', 'up', 'am', 'as', 'be', 'oh', 'ok']);

/**
 * A name made from a key, as the dashboard makes it, for when there is no title: util-video-creator reads
 * Video Creator and ga4-attribution-auditor GA4 Attribution Auditor. known: false leaves the list of brands
 * and acronyms out, for a name the customer typed.
 */
export function wordsFromKey(key: string, { known = true }: { known?: boolean } = {}): string {
  return key.replace(/^util-/, '').replace(/-/g, ' ').replace(/\b\w+\b/g, word => {
    const lower = word.toLowerCase();
    if (known && Object.prototype.hasOwnProperty.call(KEY_WORDS, lower)) return KEY_WORDS[lower];
    if (word.length <= 2 && !TITLE_CASE_2L.has(lower)) return word.toUpperCase();
    return `${word.charAt(0).toUpperCase()}${word.slice(1)}`;
  });
}

/**
 * A custom skill or scheduled task as people see it, by the name the dashboard makes from its key, with the
 * key the tools take: GA4 Attribution Auditor (`cs-cron-ga4-attribution-auditor`). known is false for a task
 * the customer named. A key that is not plain words shows alone.
 */
export function taskLabel(key: string, known = true): string {
  const words = key.replace(/^cs-(cron-)?/, '');
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(words) ? `${wordsFromKey(words, { known })} (${quotedSpan(key)})` : quotedSpan(key);
}

/** Whether a task's name comes from Wiro's words: one the customer created and named reads as typed. */
export function taskNamedByWiro(task: { source?: string; userCreated?: boolean; ownerSkills?: string[] }): boolean {
  return !(task.source === 'user' || task.source === 'user-created' || task.userCreated === true) || (task.ownerSkills?.length ?? 0) > 0;
}

/**
 * A skill as people see it, by its catalog title, with the name apply_agent_skills takes: Video Creator
 * (`util-video-creator`). Without the title, words made from the name stand in for it.
 */
export function skillLabel(name: string, titles?: ReadonlyMap<string, string>): string {
  return `${titles?.get(name) ?? wordsFromKey(name)} (\`${name}\`)`;
}

/**
 * The skills a paused task waits for, one from each list, by their titles where titles has them: "A",
 * "A or B", or "A and one of B or C". several is true when more than one skill has to come on.
 */
function waitedSkills(groups: readonly (readonly string[])[], titles?: ReadonlyMap<string, string>): { text: string; several: boolean } {
  const lists = groups.map(group => group.map(name => skillLabel(name, titles))).filter(list => list.length > 0);
  if (lists.length === 0) return { text: 'a skill it needs', several: false };
  if (lists.length === 1) return { text: nameList(lists[0], 'or'), several: false };
  return { text: nameList(lists.map(list => (list.length === 1 ? list[0] : `one of ${nameList(list, 'or')}`)), 'and'), several: true };
}

/**
 * Why a paused task does not run, as a clause that names the skills to turn on (offSkills, one from each
 * list). Its own on/off state stays as it is: a task that is on runs again once they are on, and one that is
 * off also needs turning on.
 */
export function skillOffText(task: Pick<AgentTask, 'enabled' | 'offSkills'>, titles?: ReadonlyMap<string, string>): string {
  const waited = waitedSkills(task.offSkills ?? [], titles);
  return task.enabled
    ? `it is paused until ${waited.text} ${waited.several ? 'are' : 'is'} on`
    : `it also needs ${waited.text} turned on to run`;
}

/** A task that waits for skills (lists, one from each) as a sentence with a space before it: " `key` stays paused until A is on." */
export function waitingTaskSentence(
  key: string,
  groups: readonly (readonly string[])[],
  titles?: ReadonlyMap<string, string>,
  verb = 'stays paused',
): string {
  const waited = waitedSkills(groups, titles);
  return ` ${taskLabel(key)} ${verb} until ${waited.text} ${waited.several ? 'are' : 'is'} on.`;
}

/**
 * The paused tasks among these, each as a sentence that names the skills to turn on, with a space before it.
 * A saved credential turns such a task on, but it stays paused until they are on; verb says it otherwise,
 * such as "is paused" for a task the change at hand paused.
 */
export function skillOffTasksNote(
  tasks: ReadonlyArray<{ key: string; offSkills?: string[][]; skillOff?: boolean }>,
  titles?: ReadonlyMap<string, string>,
  verb = 'stays paused',
): string {
  return tasks.filter(task => task.skillOff).map(task => waitingTaskSentence(task.key, task.offSkills ?? [], titles, verb)).join('');
}

/**
 * A scheduled task as a list line: name and key, on or off, schedule and description, then shortenedNote if its text
 * was cut. titles names the skills a paused task waits for as people see them.
 */
export function formatScheduledTaskLine(task: AgentTask, shortenedNote = '', titles?: ReadonlyMap<string, string>): string {
  return `- ${taskLabel(task.key, taskNamedByWiro(task))} ${task.enabled ? 'on' : 'off'}${task.notWritten ? ' (its text is not written yet, so it does not run)' : ''}${task.editable === false ? ' (the template\'s text, which cannot be changed)' : ''}${task.skillOff ? ` (${skillOffText(task, titles)})` : ''}${task.interval ? `, ${task.interval}` : ''}${task.description ? `: ${quotedSpan(task.description)}` : ''}${task.instructionsTruncated ? shortenedNote : ''}`;
}

/** A custom instruction as a list line: name and key, on or off and description, then shortenedNote if its text was cut. */
export function formatCustomInstructionLine(task: AgentTask, shortenedNote = ''): string {
  return `- ${taskLabel(task.key, taskNamedByWiro(task))} ${task.enabled ? 'on' : 'off'}${task.description ? `: ${quotedSpan(task.description)}` : ''}${task.instructionsTruncated ? shortenedNote : ''}`;
}

/** A rate in USD per 1M tokens, with cents and up to four decimals: $6.25, $0.125. */
export function formatRateUsd(value: number): string {
  return `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}

/** Each model with what 1M input and output tokens cost in USD, separated by semicolons. */
export function formatModelRates(models: ReadonlyArray<{ slug: string; label?: string; inputUsdPer1M?: number; outputUsdPer1M?: number }>): string {
  return models.map(model => {
    const name = model.label ? `${model.label} (${model.slug})` : model.slug;
    return model.inputUsdPer1M !== undefined && model.outputUsdPer1M !== undefined
      ? `${name} ${formatRateUsd(model.inputUsdPer1M)} and ${formatRateUsd(model.outputUsdPer1M)}`
      : `${name} rate unknown`;
  }).join('; ');
}

/** The chat and scheduled-task models, then every model the agent can switch to with its rates. */
function formatModelsLine(agent: AgentDetail): string | null {
  const choices = agent.selectableModels ?? [];
  const nameOf = (slug: string | null) => (slug ? choices.find(model => model.slug === slug)?.label ?? slug : 'the default model');
  const parts: string[] = [];
  if (agent.models) parts.push(`chat ${nameOf(agent.models.chat)}, scheduled tasks ${nameOf(agent.models.cron)}.`);
  if (choices.length > 0) {
    parts.push(`Models you can switch to, in USD per 1M input and output tokens: ${formatModelRates(choices)}.`);
  }
  return parts.length > 0 ? `**Models:** ${parts.join(' ')}` : null;
}

/** titles names skills as people see them: the agent's own (activeSkillTitles) and those a paused task waits for (pausedSkillTitles). */
/** extraLines: sections that go before the dashboard link, such as the agent's connectors. */
export function formatAgentDetail(
  agent: AgentDetail,
  plainMember = false,
  titles?: ReadonlyMap<string, string>,
  extraLines: readonly string[] = [],
): string {
  const lines = formatAgentSummaryLines(agent, plainMember);
  if (agent.lastActivityAt) lines.push(`**Last activity:** ${agent.lastActivityAt}`);
  const plans = agent.pricing ? planLineText(agent.pricing) : '';
  if (plans) {
    // The plans' prices today, the same for every agent. A plan that started at
    // another price keeps it until a change or a renewal moves it.
    lines.push(`**Plans:** ${plans}. Every plan includes every skill. After the included AI usage, the agent uses the workspace's Wiro balance. A move to a larger plan starts now, and a move to a smaller one at the next renewal.`);
  }
  const models = formatModelsLine(agent);
  if (models) lines.push(models);
  if (agent.timezone !== undefined) {
    lines.push(`**Time zone:** ${agent.timezone?.trim() ? agent.timezone : 'UTC, the default'}. Scheduled tasks run in it.`);
  }
  if (agent.chatSetup) lines.push(`**Setup from chat:** ${chatSetupLabel(agent.chatSetup)}`);
  if (agent.setupRequired) {
    lines.push(agent.missingCredentials.length > 0
      ? `**Setup required:** missing ${agent.missingCredentials.map(item => item.title).join(', ')}`
      : '**Setup required:** yes');
  }
  if (agent.skills.length > 0) lines.push(`**Skills:** ${agent.skills.map(name => skillLabel(name, titles)).join(', ')}`);
  if (agent.channels.length > 0) {
    lines.push(`**Channels:** ${agent.channels.map(channel => `${channel.title} ${channel.enabled ? 'on' : channel.configured ? 'configured' : 'off'}`).join(', ')}`);
  }
  if (agent.credentials.length > 0) {
    lines.push('', '### Credentials', '');
    for (const credential of agent.credentials) {
      const state = credential.connected
        ? 'connected'
        : credential.requiredMissing
          ? 'missing (required)'
          : credential.filled
            ? 'filled'
            : 'not set';
      lines.push(`- ${credential.title} (\`${credential.key}\`): ${state}${credential.optional ? ', optional' : ''}`);
    }
  }
  if (agent.scheduledTasks.length > 0) {
    lines.push('', '### Scheduled tasks', '');
    for (const task of agent.scheduledTasks) lines.push(formatScheduledTaskLine(task, shortenedNote(task.key), titles));
  }
  if (agent.customInstructions.length > 0) {
    lines.push('', '### Custom instructions', '');
    for (const task of agent.customInstructions) lines.push(formatCustomInstructionLine(task, shortenedNote(task.key)));
  }
  lines.push(...extraLines, '', `Dashboard: ${agent.dashboardUrl}`);
  return lines.join('\n');
}

// Custom skill keys get the same canonical shape the server gives them, so a
// key can be compared with the template's own entries before deploying.
export function normalizeCustomSkillKey(input: string, interval?: string | null): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  let prefix: string;
  let body: string;
  if (trimmed.startsWith('cs-cron-')) {
    prefix = 'cs-cron-';
    body = trimmed.slice('cs-cron-'.length);
  } else if (trimmed.startsWith('cs-')) {
    prefix = 'cs-';
    body = trimmed.slice('cs-'.length);
  } else if (trimmed.startsWith('cron-')) {
    prefix = 'cs-';
    body = trimmed;
  } else {
    const scheduled = typeof interval === 'string'
      && !['', 'manual', 'false'].includes(interval.trim().toLowerCase());
    prefix = scheduled ? 'cs-cron-' : 'cs-';
    body = trimmed;
  }
  if (body.length === 0 || body.length > 60) return null;
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(body) ? prefix + body : null;
}

const GUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isGuid(value: string): boolean {
  return GUID_PATTERN.test(value.trim());
}

// ---------------------------------------------------------------------------
// Reading and waiting
// ---------------------------------------------------------------------------

export interface AgentApiClient {
  post<T = Record<string, unknown>>(
    path: string,
    body?: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T>;
}

type UserAgentEnvelope = ApiEnvelope & { useragents?: unknown };

/** Reads one agent's Detail row; tool results are built from it with toAgentDetail or toAgentSummary. */
export async function readAgentDetail(
  client: AgentApiClient,
  guid: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body = requireApiSuccess(
    await client.post<UserAgentEnvelope>('/UserAgent/Detail', { guid }, signal),
    'The agent could not be read.',
  );
  const rows = Array.isArray(body.useragents) ? body.useragents.filter(isPlainObject) : [];
  if (!rows[0]) throw new Error(AGENT_NOT_FOUND_TEXT);
  return rows[0];
}

// Every Detail read prices the agent, so polling stays slower than for tasks.
export function agentPollInterval(elapsedMs: number): number {
  return elapsedMs < 60_000 ? 5_000 : 10_000;
}

export interface AgentWaitResult {
  row: Record<string, unknown>;
  /** False when no read succeeded, so row is the fallback row passed in. */
  fresh: boolean;
  settled: boolean;
  elapsedMs: number;
}

/** Reads the agent until its status is no longer stopping, queued or starting. */
export async function waitForAgentToSettle(
  client: AgentApiClient,
  guid: string,
  waitSeconds: number,
  extra: ToolCallContext | undefined,
  fallbackRow: Record<string, unknown>,
): Promise<AgentWaitResult> {
  const result = await pollUntil({
    read: signal => readAgentDetail(client, guid, signal),
    isDone: row => !isTransitionalStatus(readAgentStatus(row)),
    timeoutMs: waitSeconds * 1000,
    signal: extra?.signal,
    interval: agentPollInterval,
    onPoll: (row, elapsedMs) => reportProgress(
      extra,
      elapsedMs,
      `Agent status: ${describeAgentStatus(readAgentStatus(row))}`,
    ),
  });
  return {
    row: result.value ?? fallbackRow,
    fresh: result.value !== undefined,
    settled: result.done,
    elapsedMs: result.elapsedMs,
  };
}

export interface NextAction {
  tool: string;
  arguments: Record<string, unknown>;
  reason: string;
}

/** The credential that holds the Wiro project an agent runs models with. */
export const WIRO_PROJECT_CREDENTIAL = 'wiro';

/** The call that connects a Wiro project to an agent. It shows the project first; lead says why it comes now. */
export function bindProjectStep(agentGuid: string, lead: string): NextAction {
  return {
    tool: 'bind_agent_project',
    arguments: { agent_guid: agentGuid },
    reason: `${lead} This shows the project first and changes nothing without confirm: true, and no key is needed.`,
  };
}

/** The call that starts on the first missing credential, with every argument it needs. */
export function missingCredentialStep(agent: Pick<AgentDetail, 'guid' | 'missingCredentials'>): NextAction | undefined {
  const missing = agent.missingCredentials[0];
  if (!missing) return undefined;
  const keys = agent.missingCredentials.map(item => item.key).join(', ');
  if (missing.key === WIRO_PROJECT_CREDENTIAL) {
    return bindProjectStep(agent.guid, `Provide the missing credentials (${keys}), starting with ${missing.title}.`);
  }
  return {
    tool: 'set_agent_credentials',
    arguments: { agent_guid: agent.guid, credential: missing.key },
    reason: `Provide the missing credentials (${keys}). This lists the ${missing.title} fields to ask the user for.`,
  };
}

/**
 * The most useful next call for an agent in this state, if any. For a team
 * member without admin rights it is only the wait for a status that moves on
 * by itself.
 */
export function nextStepForAgent(agent: AgentDetail, waitSeconds: number, plainMember = false): NextAction | undefined {
  const wait = isTransitionalStatus(agent.status)
    ? {
      tool: 'get_my_agent',
      arguments: { agent_guid: agent.guid, wait_seconds: waitSeconds },
      reason: 'Wait until the agent has settled. Do not repeat the action that started it.',
    }
    : undefined;
  if (plainMember) return wait;
  // A plan that has not ended takes no new one: its payment is settled in the dashboard.
  if (agent.status === 6 && agent.subscription?.status !== 'active' && !isUnsettledPlan(agent.subscription)) {
    return {
      tool: 'manage_agent_billing',
      arguments: { agent_guid: agent.guid, action: 'subscribe' },
      reason: 'The agent has no paid plan. This returns the price; nothing is charged without confirm: true.',
    };
  }
  const missing = agent.missingCredentials[0];
  if (missing) return missingCredentialStep(agent);
  if (wait) return wait;
  if ((agent.status === 0 || agent.status === 5) && startNeedsPlan(agent)) {
    const action = planActionForStart(agent);
    return action
      ? {
        tool: 'manage_agent_billing',
        arguments: { agent_guid: agent.guid, action },
        reason: 'The agent has no active plan, so it cannot start. This returns the price; nothing is charged without confirm: true.',
      }
      : undefined;
  }
  if (agent.status === 0 || agent.status === 5) {
    return {
      tool: 'control_agent',
      arguments: { agent_guid: agent.guid, action: 'start' },
      reason: agent.status === 5 ? 'Retry the failed start.' : 'Start the agent.',
    };
  }
  return undefined;
}

// Refusals known to leave the wallet untouched (93: a spend limit refused the purchase; 97: among others, a
// balance too short for a plan payment).
const PRE_CHARGE_CODES = new Set([93, 95, 96, 97, 99, 101, 102, 103, 104, 105, 106, 107, 108, 109]);

const WALLET_NOT_READ = /could not retrieve wallet balance/i;

/** Whether a refusal says the wallet could not be read, which says nothing about what it holds. */
export function isWalletNotRead(error: unknown): boolean {
  return error instanceof ApiResultError && WALLET_NOT_READ.test(error.message);
}

/** The words after such a refusal. No funds are asked for: the wallet may hold plenty. */
export const WALLET_NOT_READ_NOTE = 'Wiro could not read the balance just now. That is not a low balance, and nothing was charged. Try again in a moment; if it keeps saying so, get_account shows the wallet.';

const PRE_CHARGE_REFUSALS: RegExp[] = [
  /insufficient wallet balance/i,
  WALLET_NOT_READ,
  /wallet deduction failed/i,
  /subscription (is )?already active/i,
  /already on (the )?(starter|pro|max) (tier|plan)/i,
  /no active subscription|active subscription required|no expired subscription found/i,
  /stripe subscriptions must be/i,
  /downgrading to starter is not supported|targettier must be|tier must be 'starter'|change the plan with upgradetier/i,
  /failed to compute (target-tier )?pricing|must be greater than \$0|failed to apply pricing snapshot/i,
  /failed to create subscription record|subscription record returned invalid id/i,
  /payment for this agent is already being processed|checkout for this agent is already being opened/i,
  /confirm this agent's previous checkout|card checkouts for a team agent|payment system not configured/i,
  /agent not found|team admin|don't have access|access denied|must own this/i,
  /switch to (the )?(team|personal) context|belongs to a different team/i,
  /^request parameter \[/i,
  /mutually exclusive|agent terms acceptance|customskills must be|skill key may only contain/i,
  /^unknown skill: /i,
  /is not in the skill registry\./i,
  // Connectors chosen at a deploy: Wiro refuses a list it cannot keep before it writes or charges anything.
  /^unknown connector: |^connectors (must be a list of connector slugs|takes at most \d+ connectors)|^the connector catalog could not be read\./i,
  /^the (tier|plan) change could not be saved\./i,
  // Anchored: "The wallet was charged $X, but the plan could not be saved." is a paid outcome.
  /^the plan could not be saved\. nothing was charged; please try again in a minute\./i,
  /^no active plan\.|plan changed while this was asked for|no renewal to change/i,
  /^could not read the agent's plan\. nothing was changed; please retry\./i,
  /^the agent's plan could not be read\. nothing was charged; please retry\./i,
  /^the (starter|pro|max) plan is smaller than this agent's (starter|pro|max) plan, so this is not an upgrade\. nothing was changed\./i,
  /^this agent is on the (starter|pro|max) plan now, so (starter|pro|max) is an upgrade\. nothing was changed\./i,
  /^the move to the (starter|pro|max) plan started with this billing period, and its payment moves the agent there, so it can no longer be undone\. nothing was changed\./i,
  // A move to a larger plan while the plan's renewal is due.
  /^this plan's renewal is due, so it can't be upgraded until it renews\. .*nothing was charged\./i,
  /^the (scheduled )?plan change could not be (scheduled|cancelled)\./i,
  /^we couldn't (schedule|undo) the cancellation\./i,
  /enabledchannels is not accepted|credentials must be an object|credential field|is missing required fields/i,
  // A field the connection flow fills, or one Wiro fills: "is managed by the platform", as Wiro words it now, or
  // "by Wiro", as it did.
  /chat mode is not accepted|is managed by (wiro|the platform|the connection flow)|^agent-[a-z-]+$/i,
  /^failed to deploy agent|failed to save communication channel settings|failed to save custom skill/i,
];

/** Whether a result:false answer is one of the refusals known to leave the wallet untouched. */
export function isPreChargeRefusal(error: unknown): boolean {
  if (!(error instanceof ApiResultError)) return false;
  if (error.codes.some(code => PRE_CHARGE_CODES.has(Number(code)))) return true;
  return PRE_CHARGE_REFUSALS.some(pattern => pattern.test(error.message.trim()));
}

const CHARGED_START = 'The wallet was charged ';
const CHARGED_END = /, but the ((tier change|plan change|renewal) did not finish|plan could not be saved)\. Please contact support and do not try again\.$/;

/**
 * Whether a result:false answer says what the wallet paid. Its sentence is the
 * whole outcome: it is shown as it is, and the call is not repeated.
 */
export function isKnownPaidOutcome(error: unknown): boolean {
  if (!(error instanceof ApiResultError)) return false;
  const message = error.message.trim();
  return message.startsWith(CHARGED_START) && CHARGED_END.test(message);
}

/**
 * Whether a result:false answer carries code 110. Its answer is the whole outcome:
 * the change is reported as failed, what the agent and the wallet show is read by
 * hand, and the call is not repeated.
 */
export function isKnownFailedChange(error: unknown): boolean {
  return error instanceof ApiResultError && error.codes.some(code => Number(code) === 110);
}

/**
 * After a paid request was sent, whether it may still have gone through.
 * Only the known refusals, an answer that says what the wallet paid or carries
 * code 110, and client errors (other than a timeout or rate limit) settle it; any
 * other answer, a network failure or a server error leaves it open.
 */
export function outcomeUnknown(error: unknown): boolean {
  if (error instanceof ApiResultError) return !isPreChargeRefusal(error) && !isKnownPaidOutcome(error) && !isKnownFailedChange(error);
  if (error instanceof WiroApiError) {
    return error.status >= 500 || error.status === 408 || error.status === 429;
  }
  return true;
}

/** Advice for a status reached after a start, renew or deploy. With the agent, a failed agent without a plan is sent to billing. */
export function settledStatusAdvice(status: number | null, plainMember = false, agent?: Pick<AgentSummary, 'guid' | 'workspace' | 'subscription' | 'usage'>): string {
  if (!plainMember && agent && status === 5 && startNeedsPlan(agent)) {
    return `The agent failed to start. ${noPlanStartHint(agent)}`;
  }
  if (plainMember && status === 5) {
    return `The agent failed to start. On this team agent, ${TEAM_AGENT_MANAGERS} can start it again and read its logs.`;
  }
  if (plainMember && status === 6) {
    return `The agent needs setup: it has no paid plan, or required credentials are missing. ${MEMBER_SETUP_HELP}`;
  }
  switch (status) {
    case 4:
      return 'The agent is running. send_agent_message with agent set to its guid talks to it.';
    case 5:
      return 'The agent failed to start. get_agent_activity with kind logs may show why, and control_agent with action start retries.';
    case 0:
      return 'The agent is stopped. Right after a start this means it has no active plan, or someone stopped it.';
    case 6:
      return 'The agent needs setup: it has no paid plan, or required credentials are missing.';
    default:
      return agentStatusHint(status, plainMember);
  }
}

/** Advice for a read, which cannot tell whether a start came first: a stopped agent gets what holds now. */
export function readStatusAdvice(agent: Pick<AgentSummary, 'guid' | 'workspace' | 'status' | 'subscription' | 'usage'>, plainMember = false): string {
  if (agent.status !== 0) return settledStatusAdvice(agent.status, plainMember, agent);
  if (plainMember) return `The agent is stopped. On this team agent, ${TEAM_AGENT_MANAGERS} can start it.`;
  return startNeedsPlan(agent)
    ? `The agent is stopped. ${noPlanStartHint(agent)}`
    : 'The agent is stopped. control_agent with action start starts it.';
}
