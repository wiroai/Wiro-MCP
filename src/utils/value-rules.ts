import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { asString, toNumber } from './api.js';
import {
  controlsPageUrl,
  isoTime,
  listedRuleLine,
  readRulesOf,
  rowsOf,
  ruleBaseShape,
  ruleBaseView,
  textValue,
  toRuleBase,
  unixValue,
  utcText,
  type Caller,
  type ControlsWorkspace,
  type LinkedWorkspace,
  type RuleBase,
  type RulesOf,
  type Surface,
} from './controls.js';
import { quotedSpan } from './quoted-text.js';
import { goesText, keepWords } from './retention.js';

// The kinds of Controls rules that say how something is done instead of what may run: Data Retention (how long the
// content of a run is kept after it ends), PII Protection (text model runs hide personal data from the model, whatever
// the run asks for) and Data Storage (where files are stored, and which storage of the user's own gets a copy). Here are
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

// ------------------------------------------------------------- Data Storage

/** Where a rule can have files stored. paris is the Wiro CDN, where they are without a rule. */
export const STORAGE_LOCATIONS = ['paris', 'istanbul'] as const;

/** What a storage gets a copy of: every file, given or made, or only the files that are made. */
export const STORAGE_COPIES = ['all', 'outputs'] as const;
export type StorageCopies = (typeof STORAGE_COPIES)[number];

/** Data Retention and a storage of the user's own: what each tool of the two says about the other. */
export const RETENTION_LEAVES_COPIES = 'Data Retention deletes files from Wiro\'s servers and CDN. A copy in a storage of your own '
  + 'stays there until you delete it.';
export const COPIES_ARE_YOURS = 'The copies are yours. Wiro never deletes them, also when Data Retention deletes the file at Wiro.';

export const NO_STORAGE_RULES = 'No Data Storage rules: files are stored on the Wiro CDN (Paris, France), and no storage of your own gets a copy.';
export const STORAGE_RULES_ADD_UP = 'Every rule that covers a file counts: Istanbul wins over Paris, and every storage that a rule '
  + 'names gets its copy. A narrower rule can add to a wider one, and take nothing away from it.';
export const SOME_STORAGE_RULES = `${STORAGE_RULES_ADD_UP} A rule counts for files stored from then on.`;

export interface StorageRule extends RuleBase {
  location: string;
  /** The connected storage that gets a copy; undefined for none. */
  storageGuid?: string;
  copies: StorageCopies;
}

/** A storage of the user's own that a person connected. Who may not change the rules gets no more than its name, kind and state. */
export interface ConnectedStorage {
  guid: string;
  name: string;
  kind: string;
  failing: boolean;
  failingSince?: number;
  lastError?: string;
  waiting: number;
  givenUp: number;
  /** Why the last file it refused could not be copied. Wiro may still be trying that one. */
  fileError?: string;
}

export interface StorageList extends RulesOf<StorageRule> {
  storages: ConnectedStorage[];
}

/** A rule row of DataStorage/List or /Set, rebuilt from an allowlist. */
export function toStorageRule(row: Record<string, unknown>): StorageRule | null {
  const base = toRuleBase(row);
  if (!base) return null;
  const storageGuid = textValue(row.storageguid, 64);
  return {
    ...base,
    location: textValue(row.location, 20) ?? 'paris',
    ...(storageGuid ? { storageGuid } : {}),
    copies: row.copies === 'outputs' ? 'outputs' : 'all',
  };
}

/** A storage row of DataStorage/List, rebuilt from an allowlist: its address and its access key stay out. */
function toConnectedStorage(row: Record<string, unknown>): ConnectedStorage | null {
  const guid = textValue(row.guid, 64);
  if (!guid) return null;
  const failingSince = unixValue(row.failingsince);
  const lastError = textValue(row.lasterror);
  const givenUp = Math.max(0, toNumber(row.failed) ?? 0);
  const fileError = textValue(row.failederror);
  return {
    guid,
    name: textValue(row.name) ?? guid,
    kind: textValue(row.kind, 20) ?? '',
    failing: row.state === 'failing',
    ...(failingSince ? { failingSince } : {}),
    ...(lastError ? { lastError } : {}),
    waiting: Math.max(0, toNumber(row.waiting) ?? 0),
    givenUp,
    ...(fileError ? { fileError } : {}),
  };
}

/** The workspace's Data Storage rules and its connected storages. Throws when they cannot be read. */
export async function readStorageList(client: WiroClient, signal?: AbortSignal): Promise<StorageList> {
  const { list, body } = await readRulesOf(client, '/DataStorage/List', toStorageRule, 'The Data Storage rules could not be read.', signal);
  return { ...list, storages: rowsOf(body.storages).map(toConnectedStorage).filter((row): row is ConnectedStorage => row !== null) };
}

function placeText(location: string): string {
  if (location === 'istanbul') return 'in Istanbul, Türkiye';
  return location === 'paris' ? 'on the Wiro CDN (Paris, France)' : `at ${quotedSpan(location)}`;
}

/** A Data Storage rule in plain words. */
export function storageRuleWords(rule: Pick<StorageRule, 'location' | 'storageGuid' | 'copies'>, storages: ConnectedStorage[]): string {
  const stored = `files are stored ${placeText(rule.location)}`;
  if (!rule.storageGuid) return stored;
  const name = storages.find(({ guid }) => guid === rule.storageGuid)?.name;
  if (!name) return `${stored}, and no copy is made: the storage the rule names (guid ${quotedSpan(rule.storageGuid)}) is not connected any more`;
  return `${stored}, and a copy of ${rule.copies === 'all' ? 'every file, given or made,' : 'the files that are made'} goes to ${quotedSpan(name)}`;
}

export const storageRuleViewSchema = z.object({
  ...ruleBaseShape,
  location: z.string().describe('Where the files are stored: paris (the Wiro CDN in Paris, France, as without a rule) or istanbul (Istanbul, Türkiye).'),
  storageGuid: z.string().optional().describe('The connected storage that gets a copy. Absent when none does.'),
  storageName: z.string().optional(),
  copies: z.enum(STORAGE_COPIES).optional()
    .describe('What that storage gets a copy of: all (every file, given or made) or outputs (the files that are made). Absent without a storage.'),
}).loose();

export function storageRuleView(rule: StorageRule, { storages }: StorageList, caller: Caller | undefined): z.infer<typeof storageRuleViewSchema> {
  const storageName = storages.find(({ guid }) => guid === rule.storageGuid)?.name;
  return {
    ...ruleBaseView(rule, caller),
    location: rule.location,
    ...(rule.storageGuid ? { storageGuid: rule.storageGuid, ...(storageName ? { storageName } : {}), copies: rule.copies } : {}),
    summary: storageRuleWords(rule, storages),
  };
}

export function storageRuleLine(rule: StorageRule, { storages, workspace }: StorageList, caller: Caller | undefined): string {
  return listedRuleLine(rule, storageRuleWords(rule, storages), workspace.kind, caller);
}

export const connectedStorageSchema = z.object({
  guid: z.string(),
  name: z.string().describe('The name a person gave it. manage_data_storage takes it, or the guid, as storage.'),
  kind: z.string().describe('s3 (an S3 bucket) or sftp (an SFTP server).'),
  state: z.enum(['ok', 'failing']).describe('failing: it takes no files now. That stops nothing at Wiro: its copies wait and are tried again for 7 days.'),
  failingSince: z.string().optional(),
  lastError: z.string().optional().describe('Why it takes no files.'),
  waitingFiles: z.number().int().optional().describe('Files that wait for their copy.'),
  givenUpFiles: z.number().int().optional().describe('Files Wiro stopped trying to copy. Try Again on the Data Storage page sends them.'),
  fileError: z.string().optional().describe('Why the last file it refused could not be copied. While no file was given up, Wiro is still trying that one.'),
}).loose();

export function connectedStorageView(storage: ConnectedStorage): z.infer<typeof connectedStorageSchema> {
  const failingSince = isoTime(storage.failingSince);
  return {
    guid: storage.guid,
    name: storage.name,
    kind: storage.kind,
    state: storage.failing ? 'failing' : 'ok',
    ...(failingSince ? { failingSince } : {}),
    ...(storage.lastError ? { lastError: storage.lastError } : {}),
    ...(storage.waiting > 0 ? { waitingFiles: storage.waiting } : {}),
    ...(storage.givenUp > 0 ? { givenUpFiles: storage.givenUp } : {}),
    ...(storage.fileError ? { fileError: storage.fileError } : {}),
  };
}

/** "takes no files since December 30, 2026 at 10:00 UTC: The server refused the connection." */
export function failingText({ failingSince, lastError }: ConnectedStorage): string {
  return `takes no files ${failingSince ? `since ${utcText(failingSince)}` : 'now'}${lastError ? `: ${lastError}` : '.'}`;
}

function connectedStorageLine(storage: ConnectedStorage): string {
  const kind = storage.kind === 's3' ? ', an S3 bucket' : storage.kind === 'sftp' ? ', an SFTP server' : '';
  const files = (count: number, one: string, more: string) => (count > 0
    ? [`${count.toLocaleString('en-US')} ${count === 1 ? `file ${one}` : `files ${more}`}`]
    : []);
  const counts = [...files(storage.waiting, 'waits for its copy', 'wait for their copy'), ...files(storage.givenUp, 'was given up', 'were given up')];
  return `- ${quotedSpan(storage.name)}${kind} (guid ${quotedSpan(storage.guid)}): `
    + `${storage.failing ? failingText(storage) : 'takes files.'}${counts.length > 0 ? ` ${counts.join(', and ')}.` : ''}`
    + `${storage.fileError ? ` Last error: ${storage.fileError}` : ''}`;
}

/** Who connects a storage, for every text that could make somebody offer its key in the chat. */
export function connectText(workspace?: LinkedWorkspace): string {
  return `Only a person connects, changes, tries or disconnects a storage, at ${controlsPageUrl('data-storage', workspace)}. No tool `
    + 'does, and none takes its access key, password or private key.';
}

/** The connected storages as a part of an answer. */
export function connectedStorageLines({ storages, workspace }: StorageList): string[] {
  return ['', `### Your Own Storages (${storages.length})`, '', ...(storages.length === 0
    ? ['No storage is connected.']
    : [
      ...storages.map(connectedStorageLine),
      '',
      `${COPIES_ARE_YOURS} A storage that takes no files stops nothing at Wiro: its copies wait and are tried again for 7 days.`,
    ]), connectText(workspace)];
}
