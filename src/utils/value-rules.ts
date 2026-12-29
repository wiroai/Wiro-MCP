import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { asString, toNumber } from './api.js';
import {
  listedRuleLine,
  readRulesOf,
  ruleBaseShape,
  ruleBaseView,
  toRuleBase,
  type Caller,
  type ControlsWorkspace,
  type RuleBase,
  type RulesOf,
  type Surface,
} from './controls.js';
import { goesText, keepWords } from './retention.js';

// The two kinds of Controls rules that hold one value: Data Retention (how long the content of a run is kept after it
// ends) and PII Protection (text model runs hide personal data from the model, whatever the run asks for). Here are
// their lists and the words for a rule; what every kind of rule shares is in controls.ts.

const DAY = 86_400;

// ----------------------------------------------------------- Data Retention

/** The longest time Wiro takes in a rule: ten years. */
export const MAX_KEEP_SECONDS = 3_650 * DAY;

/** How long agents, Studio and the Workflow Agent keep their chats and runs at least, where the list does not say it. */
const AGENT_KEEP_SECONDS = DAY;

/** The ways in whose runs an agent, Studio or the Workflow Agent starts. */
const AGENT_SURFACES: readonly string[] = ['agent', 'studio', 'workflow-agent'];

type RuleTarget = Pick<RuleBase, 'scope' | 'target'>;

export interface RetentionRule extends RuleBase {
  keepSeconds: number;
}

export interface RetentionList extends RulesOf<RetentionRule> {
  /** What agents, Studio and the Workflow Agent keep at least: an agent answers from what was said before. */
  agentKeepSeconds: number;
}

/** A rule row of DataRetention/List, /Preview or /Set, rebuilt from an allowlist. */
export function toRetentionRule(row: Record<string, unknown>): RetentionRule | null {
  const base = toRuleBase(row);
  const keepSeconds = toNumber(row.keepseconds);
  return base && keepSeconds !== null && keepSeconds >= 0 ? { ...base, keepSeconds: Math.trunc(keepSeconds) } : null;
}

/** The workspace's Data Retention rules. Throws when they cannot be read. */
export async function readRetentionList(client: WiroClient, signal?: AbortSignal): Promise<RetentionList> {
  const { list, body } = await readRulesOf(client, '/DataRetention/List', toRetentionRule, 'The Data Retention rules could not be read.', signal);
  const agentKeepSeconds = toNumber(body.agentkeepseconds);
  return { ...list, agentKeepSeconds: agentKeepSeconds !== null && agentKeepSeconds >= 0 ? agentKeepSeconds : AGENT_KEEP_SECONDS };
}

/** Whether a rule covers only what an agent, Studio or the Workflow Agent runs. */
export function onlyAgentRuns(rule: RuleTarget): boolean {
  return rule.scope === 'agent' || (rule.scope === 'surface' && AGENT_SURFACES.includes(rule.target));
}

/** Whether a rule covers everything a narrower one does: the whole wallet's rule, and for one agent the rule for all agents. */
export function coversAll(wider: RuleTarget, narrower: RuleTarget): boolean {
  if (wider.scope === 'account') return narrower.scope !== 'account';
  return wider.scope === 'surface' && wider.target === 'agent' && narrower.scope === 'agent';
}

/** How long the content of the runs a rule covers really stays: agents, Studio and the Workflow Agent have a shortest time. */
export function realKeepSeconds(rule: RuleTarget & { keepSeconds: number }, agentKeepSeconds: number): number {
  return onlyAgentRuns(rule) ? Math.max(rule.keepSeconds, agentKeepSeconds) : rule.keepSeconds;
}

/** How far an agent's activity log goes back, with a rule or without one. */
const LOG_DAYS = 180;

/** The chats with agents, Studio and the Workflow Agent that a rule covers, in words. */
function chatsText({ scope, target }: RuleTarget): string {
  if (scope === 'agent') return 'the agent\'s chats';
  if (scope === 'surface') return target === 'agent' ? 'agents\' chats' : `chats with ${target === 'studio' ? 'Studio' : 'the Workflow Agent'}`;
  const chats = 'chats with agents, Studio and the Workflow Agent';
  return scope === 'account' ? chats : `the ${scope === 'member' ? 'member' : 'key'}'s ${chats}`;
}

/**
 * What a rule deletes besides runs, also from before the rule: chats by the age of each message, soon after the rule is
 * saved, and the other two in whole days, every day.
 */
const RECORDS = [
  {
    kind: 'chats',
    // A chat counts on one of three ways in, however its messages were sent.
    covers: (rule: RuleTarget) => rule.scope !== 'surface' || AGENT_SURFACES.includes(rule.target),
    teamOnly: false,
    what: chatsText,
  },
  {
    kind: 'logs',
    // A member's or a key's rule covers nothing of an agent as a whole.
    covers: (rule: RuleTarget) => rule.scope === 'account' || rule.scope === 'agent' || (rule.scope === 'surface' && rule.target === 'agent'),
    teamOnly: false,
    leastDays: 1,
    what: (rule: RuleTarget) => (rule.scope === 'agent' ? 'the agent\'s activity log' : 'agents\' activity logs'),
  },
  {
    kind: 'team',
    // What a team's members do in Wiro's own apps, as it is kept for the team's admins: chats, log, requests, group chats.
    covers: (rule: RuleTarget) => rule.scope === 'account' || (rule.scope === 'surface' && rule.target === 'apps'),
    teamOnly: true,
    leastDays: 7,
    what: () => 'the team\'s records in Wiro\'s apps',
  },
] as const;

export type RecordKind = typeof RECORDS[number]['kind'];

/** What a rule decides about besides runs, each with how long it really stays. */
export function recordsOf(
  rule: RuleTarget & { keepSeconds: number },
  agentKeepSeconds: number,
  workspace: ControlsWorkspace['kind'],
): Array<{ kind: RecordKind; what: string; keepSeconds: number }> {
  return RECORDS
    .filter(records => records.covers(rule) && (!records.teamOnly || workspace === 'team'))
    .map(records => ({
      kind: records.kind,
      what: records.what(rule),
      keepSeconds: 'leastDays' in records
        ? Math.max(records.leastDays, Math.ceil(rule.keepSeconds / DAY)) * DAY
        : Math.max(agentKeepSeconds, rule.keepSeconds),
    }))
    // A longer time than the log's own changes nothing about it.
    .filter(records => records.kind !== 'logs' || records.keepSeconds <= LOG_DAYS * DAY);
}

/** A Data Retention rule in plain words: "content is deleted 5 minutes after a run ends", and the records that go with it. */
export function retentionWords(rule: RuleTarget & { keepSeconds: number }, agentKeepSeconds: number, kind: ControlsWorkspace['kind']): string {
  const real = realKeepSeconds(rule, agentKeepSeconds);
  const floor = real === rule.keepSeconds
    ? ''
    : ` (the rule says ${keepWords(rule.keepSeconds)}, and agents, Studio and the Workflow Agent keep theirs at least ${keepWords(agentKeepSeconds)})`;
  return [
    `content is deleted ${goesText(real, 'after a run ends')}${floor}`,
    ...recordsOf(rule, agentKeepSeconds, kind).map(({ what, keepSeconds }) => `${what} after ${keepWords(keepSeconds)}`),
  ].join('; ');
}

export const retentionRuleViewSchema = z.object({
  ...ruleBaseShape,
  keepSeconds: z.number().int().nonnegative()
    .describe('How long the content of a covered run is kept after the run ends, in seconds; 0 is right away.'),
}).loose();

export function retentionRuleView(
  rule: RetentionRule,
  { workspace, agentKeepSeconds }: RetentionList,
  caller: Caller | undefined,
): z.infer<typeof retentionRuleViewSchema> {
  return { ...ruleBaseView(rule, caller), keepSeconds: rule.keepSeconds, summary: retentionWords(rule, agentKeepSeconds, workspace.kind) };
}

export function retentionRuleLine(rule: RetentionRule, { workspace, agentKeepSeconds }: RetentionList, caller: Caller | undefined): string {
  return listedRuleLine(rule, retentionWords(rule, agentKeepSeconds, workspace.kind), workspace.kind, caller);
}

// ----------------------------------------------------------- PII Protection

/** What a PII Protection rule can cover. A deployed agent has a setting of its own, so there is no agent scope. */
export const PII_RULE_SCOPES = ['account', 'member', 'project', 'surface'] as const;

/** The ways in a PII Protection rule can name: those people and their programs start runs through. */
export const PII_RULE_SURFACES = ['web', 'api', 'mcp', 'llm-gateway', 'extension', 'apps'] as const satisfies readonly Surface[];

/**
 * The levels a rule can ask for, from the lowest up. At client and live the person's own browser keeps the values, so they
 * count on wiro.ai (surface web) only: under such a rule a run from anywhere else goes at ai.
 */
export const PII_RULE_LEVELS = ['ai', 'client', 'live'] as const;
export type PiiRuleLevel = (typeof PII_RULE_LEVELS)[number];

export interface PiiRule extends RuleBase {
  /** The lowest level a covered run takes. */
  level: string;
}

/** Whether a rule for this target can ask for client or live: it covers runs people start on wiro.ai. */
export function coversSite({ scope, target }: Pick<RuleBase, 'scope' | 'target'>): boolean {
  return scope === 'account' || scope === 'member' || (scope === 'surface' && target === 'web');
}

/** Whether the first level hides at least as much as the second. A level this version does not know hides the most. */
export function atLeastLevel(level: string, other: string): boolean {
  const rank = (value: string) => (PII_RULE_LEVELS as readonly string[]).indexOf(value);
  return rank(level) === -1 || (rank(other) !== -1 && rank(level) >= rank(other));
}

/** A rule row of PiiProtection/List or /Set, rebuilt from an allowlist. */
export function toPiiRule(row: Record<string, unknown>): PiiRule | null {
  const base = toRuleBase(row);
  return base && { ...base, level: asString(row.level)?.trim().slice(0, 20) || 'ai' };
}

/** The workspace's PII Protection rules. Throws when they cannot be read. */
export async function readPiiList(client: WiroClient, signal?: AbortSignal): Promise<RulesOf<PiiRule>> {
  return (await readRulesOf(client, '/PiiProtection/List', toPiiRule, 'The PII Protection rules could not be read.', signal)).list;
}

/** A PII Protection rule in plain words. */
export function piiRuleWords(rule: Pick<PiiRule, 'level' | 'scope'>): string {
  const words = `every text model run hides personal data from the model, at level ${rule.level} or higher`;
  if (rule.level === 'ai' || rule.scope === 'surface') return words;
  return `${words} on wiro.ai, and at level ai or higher from anywhere else`;
}

export const piiRuleViewSchema = z.object({
  ...ruleBaseShape,
  level: z.string().describe('The lowest PII Protection level a covered text model run takes: ai, client or live. client and live count on wiro.ai only; from anywhere else such a run goes at ai.'),
}).loose();

export function piiRuleView(rule: PiiRule, caller: Caller | undefined): z.infer<typeof piiRuleViewSchema> {
  return { ...ruleBaseView(rule, caller), level: rule.level, summary: piiRuleWords(rule) };
}

export function piiRuleLine(rule: PiiRule, kind: ControlsWorkspace['kind'], caller: Caller | undefined): string {
  return listedRuleLine(rule, piiRuleWords(rule), kind, caller);
}
