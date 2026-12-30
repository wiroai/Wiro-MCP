import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { errorResult, isPlainObject, requireApiSuccess, toNumber, type ApiEnvelope } from '../utils/api.js';
import {
  capitalized,
  CONTROL_SCOPES,
  previewFailure,
  previewMissingText,
  SURFACES,
  targetText,
  type ControlsWorkspace,
  type ResolvedTarget,
} from '../utils/controls.js';
import { goesText, keepWords, RIGHT_AWAY } from '../utils/retention.js';
import {
  changeOutputShape,
  checkRuleTarget,
  CONFIRM_ARGUMENTS,
  EVERY_SURFACE,
  inputError,
  locateForSet,
  removeRule,
  setValueRule,
  TARGET_ARGUMENTS,
  unchangedRule,
  withRules,
  type Removal,
  type RuleArgs,
  type ShownRule,
} from '../utils/rule-change.js';
import {
  coversAll,
  MAX_KEEP_SECONDS,
  onlyAgentRuns,
  readRetentionList,
  realKeepSeconds,
  recordsOf,
  RETENTION_LEAVES_COPIES,
  retentionRuleView,
  retentionRuleViewSchema,
  retentionWords,
  toRetentionRule,
  type RecordKind,
  type RetentionList,
  type RetentionRule,
} from '../utils/value-rules.js';
import { strictInput } from './schemas.js';

/** Under this many seconds a result is easily missed before it goes. */
const SHORT_KEEP_SECONDS = 300;
/** At most this many rules are named in one warning. */
const NAMED_RULES = 5;

const GOES_NOTE = 'What goes: the prompt, the settings and the files a run was given, its answer and its output files. Files that '
  + 'were uploaded and used in a run go too, also from Uploaded Files: with the last run that used them, at the earliest 15 '
  + 'minutes after it.';
const CHATS_NOTE = 'In a chat with an agent, Studio or the Workflow Agent each message goes by its own age, with everything before '
  + 'it in the chat, the runs the agent started for it and the files in it, and the agent forgets it too. Newer messages stay.';
const KEY_CHATS_NOTE = 'Messages from before January 2027 do not say which API key sent them, so this rule leaves those alone.';
const STAYS_NOTE = 'What stays: each run with its model, time, status and price; uploaded files that no run ever used; saved '
  + 'workflows and their files; training runs and the models they made; an agent\'s memory and the files it keeps; and what '
  + 'was published.';
const appliesNote = (earlier: boolean) => `It counts for runs that start from now on${earlier ? ', and for earlier ones too' : ''}. `
  + 'Deleted content cannot be brought back, so save what a run made before its time is up.';
const SHORTEST_NOTE = 'Every rule that applies to a run counts, and the shortest time wins.';
const PROVIDER_NOTE = 'A model\'s provider, such as OpenAI or Google, keeps its own copy by its own rules.';

interface Args extends RuleArgs {
  action: 'set' | 'remove';
  keep_seconds?: number;
  earlier?: boolean;
}

const outputSchema = z.object({
  action: z.enum(['set', 'remove']),
  ...changeOutputShape(retentionRuleViewSchema),
  earlierRuns: z.object({
    count: z.number().int().nonnegative().describe('Finished runs the rule covers that still hold their content.'),
    atLeast: z.boolean().optional().describe('True when Wiro stopped counting there: there are at least `count`.'),
    deleted: z.boolean().describe('Whether their content is deleted too, which only `earlier` does.'),
  }).loose().optional(),
}).loose();

/** Refusals that need no call: arguments that do not fit together. */
function checkArguments(args: Args): void {
  if (args.action === 'remove' && (args.keep_seconds !== undefined || args.earlier !== undefined)) {
    throw inputError('remove deletes the rule and takes no keep_seconds or earlier.');
  }
  if (args.action === 'set' && args.keep_seconds === undefined) {
    throw inputError('set needs keep_seconds: how long the content is kept after a run ends, in seconds, 0 for right away. '
      + 'Ask the user when they named no time.');
  }
  checkRuleTarget(args);
}

/** How the texts and the structured results of this tool give a rule. */
function shownRule(list: RetentionList): ShownRule<RetentionRule> {
  return {
    kind: 'data-retention',
    view: rule => retentionRuleView(rule, list, list.caller),
    words: rule => retentionWords(rule, list.agentKeepSeconds, list.workspace.kind),
  };
}

const wholeNumber = (value: unknown) => Math.max(0, Math.trunc(toNumber(value) ?? 0));

/** "1,234 messages"; where Wiro stopped counting "at least 1,234 messages", and with none counted by then no number. */
function amountText(count: number, unit: string, atLeast = false): string {
  if (count === 0 && atLeast) return `an unknown number of ${unit}s`;
  return `${atLeast ? 'at least ' : ''}${count.toLocaleString('en-US')} ${unit}${count === 1 ? '' : 's'}`;
}

/** What Preview counts, from its answer. */
interface PreviewAnswer {
  /** The rule Set would replace; null for none, undefined when the answer left it out. */
  replaces: RetentionRule | null | undefined;
  /** Finished runs the rule covers that still hold their content; atLeast where Wiro stopped counting. */
  runs: { count: number; atLeast?: boolean };
  /** How much of what goes by its own age is already past it, and would stay without this rule. */
  older: Partial<Record<RecordKind, string>>;
}

async function previewRule(
  client: WiroClient,
  body: Record<string, unknown>,
  workspace: ControlsWorkspace,
  signal: AbortSignal,
): Promise<PreviewAnswer> {
  let answer: ApiEnvelope & { replaces?: unknown; earlier?: unknown; records?: unknown };
  try {
    answer = requireApiSuccess(await client.post<typeof answer>('/DataRetention/Preview', body, signal), 'The change summary could not be made.');
  } catch (error) {
    if (signal.aborted) throw error;
    throw previewFailure(error, 'data-retention', workspace);
  }
  const { replaces } = answer;
  const earlier = isPlainObject(answer.earlier) ? answer.earlier : {};
  // Only an answer that counts the earlier runs is a preview.
  if (toNumber(earlier.runs) === null) throw new Error(previewMissingText('data-retention', workspace));
  const records = isPlainObject(answer.records) ? answer.records : {};
  const atLeast = records.capped === true;
  const messages = wholeNumber(records.agentmessages);
  const team = wholeNumber(records.teamactivity);
  return {
    replaces: isPlainObject(replaces) ? toRetentionRule(replaces) : replaces === null ? null : undefined,
    runs: { count: wholeNumber(earlier.runs), ...(earlier.capped === true ? { atLeast: true } : {}) },
    older: {
      ...(messages > 0 ? { chats: `${amountText(messages, 'message', atLeast)} in ${amountText(wholeNumber(records.agentchats), 'chat')}` } : {}),
      ...(team > 0 ? { team: amountText(team, 'record', atLeast) } : {}),
    },
  };
}

/** What a set changes that its rule does not say by itself. */
function setWarnings(before: RetentionRule | null, after: RetentionRule, { runs, older }: PreviewAnswer, earlier: boolean, list: RetentionList): string[] {
  const { workspace: { kind }, agentKeepSeconds } = list;
  const real = realKeepSeconds(after, agentKeepSeconds);
  const warnings: string[] = [];
  if (earlier && (runs.count > 0 || runs.atLeast)) {
    const those = runs.atLeast ? 'those earlier runs' : runs.count === 1 ? 'that earlier run' : `those ${amountText(runs.count, 'earlier run')}`;
    warnings.push(`The content of ${those} cannot be brought back. It is deleted soon after this change where a run's time is `
      + 'already up, and otherwise once it is.');
  }
  const wider = list.rules.filter(rule => coversAll(rule, after)).sort((a, b) => a.keepSeconds - b.keepSeconds);
  const sooner = wider[0] && realKeepSeconds({ ...after, keepSeconds: wider[0].keepSeconds }, agentKeepSeconds);
  if (sooner !== undefined && sooner <= real) {
    warnings.push(`The rule for ${targetText(wider[0], kind)} already deletes this content ${goesText(sooner, 'after a run ends')}, `
      + 'and the shortest time wins, so this rule changes nothing while that one is there.');
  }
  const longer = list.rules.filter(rule => coversAll(after, rule)
    && realKeepSeconds({ ...rule, keepSeconds: after.keepSeconds }, agentKeepSeconds) < realKeepSeconds(rule, agentKeepSeconds));
  if (longer.length > 0) {
    const names = longer.slice(0, NAMED_RULES).map(rule => targetText(rule, kind)).join('; ');
    const more = longer.length > NAMED_RULES ? `; and ${longer.length - NAMED_RULES} more` : '';
    warnings.push(`${longer.length === 1 ? 'A narrower rule keeps' : 'Narrower rules keep'} content longer: ${names}${more}. The `
      + 'shortest time wins, so this rule decides for those runs too.');
  }
  if (real < SHORT_KEEP_SECONDS) {
    warnings.push(`A result is there for only ${real === 0 ? RIGHT_AWAY : keepWords(real)} after its run ended. What nobody saved by `
      + 'then is gone, and making it again is a new charge.');
  }
  // Chats and records go by their own age, so those from before the rule go as well, also without `earlier`. What the
  // rule it replaces or a wider one deletes by that age already is nothing new.
  const already = [...(before ? [before] : []), ...wider].flatMap(rule => recordsOf(rule, agentKeepSeconds, kind));
  for (const { kind: records, what, keepSeconds } of recordsOf(after, agentKeepSeconds, kind)) {
    if (already.some(other => other.kind === records && other.keepSeconds <= keepSeconds)) continue;
    const counted = older[records];
    warnings.push(records === 'chats'
      ? `Soon after this change the rule also deletes what is older than ${keepWords(keepSeconds)} in ${what}, from before this `
        + `change too${counted ? `: ${counted} now` : ''}. That cannot be undone.`
      : `Every day the rule also deletes ${what} from more than ${keepWords(keepSeconds)} ago, from before this change too`
        + `${counted ? `: ${counted} the first day` : ''}. That cannot be undone.`);
  }
  return warnings;
}

/** What a rule means, for its summary. Once it is saved only the notes about the next runs are said again. */
function setNotes(
  target: ResolvedTarget,
  before: RetentionRule | null,
  after: RetentionRule,
  earlier: boolean,
  { agentKeepSeconds, workspace }: RetentionList,
): { summary: string[]; saved: string[] } {
  const oneSurface = target.scope === 'surface';
  const own = target.scope === 'account' || target.thisConnection ? ['It covers runs through this connection too.'] : [];
  const applies = appliesNote(earlier);
  const chats = recordsOf(after, agentKeepSeconds, workspace.kind).some(({ kind }) => kind === 'chats');
  const notes = [GOES_NOTE, ...(chats ? [CHATS_NOTE] : []), ...(chats && target.scope === 'project' ? [KEY_CHATS_NOTE] : []), STAYS_NOTE, applies];
  if (before && after.keepSeconds > before.keepSeconds) {
    notes.push('Runs that already ended and still wait for their time follow the longer time too.');
  } else if (before && !earlier) {
    notes.push('Runs that already ended and still wait for their time keep the time they have: only `earlier` makes it shorter.');
  }
  // A rule of theirs says it itself (retentionWords).
  if (!oneSurface && !onlyAgentRuns(target) && after.keepSeconds < agentKeepSeconds) {
    notes.push(`Agents, Studio and the Workflow Agent keep their chats and the content of their runs at least ${keepWords(agentKeepSeconds)}, because an agent answers from what was said before.`);
  }
  if (!oneSurface || target.target === 'workflow') notes.push('The steps of a workflow go together, counted from the end of the whole run.');
  notes.push(SHORTEST_NOTE, RETENTION_LEAVES_COPIES, PROVIDER_NOTE, ...own);
  return { summary: notes, saved: [applies, ...own] };
}

async function setRule(client: WiroClient, args: Args, list: RetentionList, signal: AbortSignal) {
  const { workspace } = list;
  const shown = shownRule(list);
  const keepSeconds = args.keep_seconds as number;
  const earlier = args.earlier === true;
  const { target, existing } = await locateForSet(client, args, list, signal);
  // Asking for the time a rule already has changes nothing. A confirmed call that asks for it is a repeat, and is saved
  // again: that is how a rule whose save was cut short reaches the runs that wait for their time.
  if (existing?.keepSeconds === keepSeconds && !earlier && !args.confirm) return unchangedRule(shown, 'set', list, target, existing);

  const preview = await previewRule(client, { scope: target.scope, target: target.target, keepseconds: keepSeconds }, workspace, signal);
  const before = preview.replaces !== undefined ? preview.replaces : existing;
  if (!target.targetName && before?.targetName) target.targetName = before.targetName;
  const { count, atLeast } = preview.runs;
  const deleted = earlier && (count > 0 || atLeast === true);
  const same = before?.keepSeconds === keepSeconds && !deleted;
  if (before && same && (earlier || !args.confirm)) {
    return unchangedRule(shown, 'set', list, target, before, earlier ? ['No finished run that it covers still holds its content.'] : []);
  }

  const after: RetentionRule = { scope: target.scope, target: target.target, ...(target.targetName ? { targetName: target.targetName } : {}), keepSeconds };
  const warnings = setWarnings(before, after, preview, earlier, list);
  const notes = setNotes(target, before, after, earlier, list);
  const runs = amountText(count, 'finished run', atLeast);
  const structured = { earlierRuns: { ...preview.runs, deleted } };
  const earlierLine = count === 0 && !atLeast
    ? 'none that this rule covers still holds its content'
    : `${runs} this rule covers still ${count === 1 ? 'holds its' : 'hold their'} content, and `
      + (earlier
        ? 'it is deleted too'
        : 'this change leaves it there. Set `earlier` to true only when the user asks for it to be deleted too');
  return setValueRule(client, shown, args, list, {
    target,
    before,
    after,
    body: { keepseconds: keepSeconds, earlier },
    arguments: { keep_seconds: keepSeconds, ...(earlier ? { earlier } : {}) },
    noRule: 'no rule, so the content of these runs stays as usual',
    again: same,
    lines: [`**Earlier runs:** ${earlierLine}`],
    structured,
    warnings,
    notes: notes.summary,
  }, answer => ({
    after: (isPlainObject(answer.rule) ? toRetentionRule(answer.rule) : null) ?? after,
    // The number of the Preview just above: Set gives one too, without saying where it stopped counting.
    lines: deleted ? [`**Earlier runs:** the content of ${runs} is deleted too, each once its time is up`] : [],
    structured,
    warnings,
    notes: notes.saved,
  }), signal);
}

/** What a removal means for the runs, and for the records the rule decides about besides them. */
function removal(rule: RetentionRule, { agentKeepSeconds, workspace }: RetentionList): Removal {
  return {
    before: 'Once it is removed, new runs keep their content as usual, and so do runs that still wait for their time, unless another rule covers them.',
    after: 'New runs keep their content as usual from now on, and so do runs that still waited for their time, unless another rule covers them.',
    notes: [
      ...recordsOf(rule, agentKeepSeconds, workspace.kind).map(({ what }) => `${capitalized(what)} stay as usual too, unless another rule covers them.`),
      'Content that is deleted already cannot be brought back.',
    ],
  };
}

export function registerManageDataRetention(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'manage_data_retention',
    {
      title: 'Change a Wiro Data Retention rule',
      description: 'Change one Data Retention rule of the connected project\'s workspace: how long Wiro keeps what a run was '
        + 'given and what it made, counted from the end of the run, for the whole wallet (account), one team member, one API '
        + 'key (project), one way in (surface) or one agent. When the time is up, the prompt, the settings, the files, the '
        + 'answer and the output files are deleted; the run itself stays, with its model, time, status and price. Chats with '
        + `agents, Studio and the Workflow Agent go by it too, after 1 day at the earliest. ${RETENTION_LEAVES_COPIES} set makes `
        + 'or changes a target\'s rule, remove deletes it. Every rule that applies to a run counts and the shortest time '
        + 'wins, so a narrower rule cannot keep longer than a wider one. Only the account owner, a team admin or the '
        + 'organization\'s owner can change rules; for anyone else this changes nothing. Without `confirm: true` it returns '
        + 'a change summary: the rule before and after, how many earlier runs it covers, what goes and what stays. Show it, '
        + 'wait for a clear yes, then repeat the call exactly as its nextAction shows. If the rule changed in between, or '
        + 'the call asks for anything else, nothing is saved and a new summary comes back.',
      inputSchema: strictInput({
        action: z.enum(['set', 'remove'])
          .describe('set makes the target\'s rule or changes its time, remove deletes the rule.'),
        scope: z.enum(CONTROL_SCOPES).optional()
          .describe('Whose runs the rule covers: account (the whole wallet), member (one team member), project (one API key), surface (one way in) or agent (one deployed agent). Needed unless rule_guid names the rule.'),
        ...TARGET_ARGUMENTS,
        surface: z.enum(SURFACES).optional().describe(EVERY_SURFACE),
        agent: z.string().trim().min(1).max(200).optional()
          .describe('Scope agent: the deployed agent, by name or guid. Its chats, its runs and its activity log are kept at least 1 day.'),
        keep_seconds: z.number().int().min(0).max(MAX_KEEP_SECONDS).optional()
          .describe('With set: how long the content is kept after a run ends, in seconds. 0 is right away, about half a minute. Common times: 60, 300 (5 minutes), 3600 (1 hour), 86400 (1 day), 604800 (7 days), 2592000 (30 days), 7776000 (90 days); any other whole number works too. Use the time the user named.'),
        earlier: z.boolean().optional()
          .describe('With set: true also deletes the content of runs that finished before this change, each once its time is up, and it cannot be brought back. Only when the user asked for earlier runs too: left out, they stay as they are.'),
        ...CONFIRM_ARGUMENTS,
      }, 'keep_seconds is in seconds: a day is 86400.'),
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        // Repeating a change asks for the same rule again, which changes nothing.
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        checkArguments(args);
        return await withRules('data-retention', args.action, () => readRetentionList(client, extra.signal), list => (args.action === 'remove'
          ? removeRule(client, shownRule(list), args, list, rule => removal(rule, list), extra.signal)
          : setRule(client, args, list, extra.signal)), extra.signal);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
