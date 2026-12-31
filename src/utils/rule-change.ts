import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { nextActionSchema } from '../tools/schemas.js';
import { ApiResultError, errorText, requireApiSuccess, type ApiEnvelope } from './api.js';
import {
  cannotChangeText,
  changeFailure,
  checkTargetArguments,
  confirmLead,
  confirmState,
  CONTROL_SCOPES,
  CONTROLS_PAGES,
  controlsPageUrl,
  isThisConnection,
  isUnknownRoute,
  NOTHING_CHANGED,
  previewMissingText,
  readFailure,
  resolveTarget,
  sameId,
  summaryId,
  summaryIdSchema,
  targetArgument,
  targetText,
  versionOf,
  wholeWallet,
  type ConfirmArgs,
  type ControlScope,
  type ControlsPage,
  type ControlsWorkspace,
  type ResolvedTarget,
  type RuleBase,
  type RulesOf,
  type Surface,
  type TargetArgs,
} from './controls.js';
import { keyAccessRefusal, type KeyAccess } from './key-access.js';
import { jsonSpan, quotedSpan } from './quoted-text.js';

// Changing one Controls rule, for manage_model_access, manage_data_retention, manage_pii_protection and
// manage_data_storage. What a change of every kind does alike is here: the answer to a connection that may not change
// rules, finding the rule a call names, the change summary that comes before a write, and the removal. A tool brings the
// words of its kind.

export type RuleKind = Exclude<ControlsPage, 'spend-limits'>;

/** The tool that changes each kind of rule, and Wiro's routes for it. */
const KINDS: Record<RuleKind, { tool: string; route: string }> = {
  'model-access': { tool: 'manage_model_access', route: '/ModelAccess' },
  'data-retention': { tool: 'manage_data_retention', route: '/DataRetention' },
  'pii-protection': { tool: 'manage_pii_protection', route: '/PiiProtection' },
  'data-storage': { tool: 'manage_data_storage', route: '/DataStorage' },
};

export const SET_UNKNOWN = 'The outcome is not known: the rule may or may not have changed. get_controls shows the rule as it '
  + 'is now, and repeating this same call is safe, since it asks for the same rule.';
const REMOVE_UNKNOWN = 'The outcome is not known: the rule may or may not be removed. get_controls shows whether it is '
  + 'still there, and repeating this same call is safe.';
export const ASK_REASON = 'Ask the user to confirm this change first.';
const SHOW_IT = 'Nothing has changed yet. Show this to the user and wait for a clear yes.';

export type Outcome = 'preview' | 'saved' | 'removed' | 'unchanged' | 'refused';

/** What a manage tool's arguments name the rule and the confirmed summary with. */
export interface RuleArgs extends Omit<TargetArgs, 'scope' | 'group'>, ConfirmArgs {
  scope?: ControlScope;
  rule_guid?: string;
}

/** How a kind shows a rule: as structured content, and in plain words for the text. */
export interface ShownRule<R extends RuleBase> {
  kind: RuleKind;
  view(rule: R): Record<string, unknown>;
  words(rule: R): string;
}

/** The arguments that name a rule's member or project, the same in every manage tool. */
export const TARGET_ARGUMENTS = {
  member: z.string().trim().min(1).max(320).optional()
    .describe('Scope member, teams only: the member, by e-mail or user id.'),
  project: z.string().trim().min(1).max(200).optional()
    .describe('Scope project: the API key\'s project, by id or exact name. Left out, this connection\'s own key.'),
};

/** What `surface` can name, for the kinds whose rules can cover every way in. */
export const EVERY_SURFACE = 'Scope surface: web (the dashboard), api (an API key), mcp (this server, hosted at mcp.wiro.ai or '
  + 'run yourself), llm-gateway, extension, apps (Wiro\'s own apps), agent (deployed agents\' own runs), studio (messages to '
  + 'Studio and the models it runs), workflow-agent (messages to the Workflow Agent) or workflow (workflow runs and their steps, '
  + 'unless an agent, Studio or the Workflow Agent started them).';

/** The last arguments of every manage tool: the rule by its guid, and the confirmed summary. */
export const CONFIRM_ARGUMENTS = {
  rule_guid: z.string().trim().min(1).max(64).optional()
    .describe('The rule\'s guid from get_controls, in place of scope and its target.'),
  confirm: z.boolean().default(false)
    .describe('Set true only by repeating the change summary\'s nextAction, after the user approved that summary.'),
  updated_at: z.number().int().min(0).optional()
    .describe('From the change summary\'s nextAction: the version of the rule the user saw. Never set it yourself.'),
  summary_id: summaryIdSchema,
};

/** What every manage tool's result has around the rule itself. */
export function changeOutputShape<V extends z.ZodType>(rule: V) {
  return {
    outcome: z.enum(['preview', 'saved', 'removed', 'unchanged', 'refused'])
      .describe('preview: a change summary, nothing changed yet. saved or removed: done. unchanged: it was already so. refused: nothing was changed, and message says why.'),
    workspace: z.object({
      kind: z.enum(['personal', 'team', 'unknown']),
      canManage: z.boolean(),
    }),
    target: z.object({
      scope: z.enum(CONTROL_SCOPES),
      target: z.string().optional(),
      targetName: z.string().optional(),
      thisConnection: z.boolean().optional(),
    }).optional(),
    before: rule.nullable().describe('The rule before the change; null when there was none.'),
    after: rule.nullable().describe('The rule after the change; null for a removal.'),
    changedSinceSummary: z.boolean().optional().describe('True when the rule changed after the summary the user saw: this is a new summary, and nothing was saved.'),
    warnings: z.array(z.string()),
    notes: z.array(z.string()),
    message: z.string(),
    dashboardUrl: z.string(),
    nextAction: nextActionSchema.optional(),
  };
}

export function inputError(text: string): Error {
  return new Error(`${text} ${NOTHING_CHANGED}`);
}

/** Checks before any call that the arguments name a rule: by its guid, or by a scope and the target that fits it. */
export function checkRuleTarget(args: RuleArgs, targets = 'member, project, surface or agent', surfaces?: readonly Surface[]): void {
  if (args.rule_guid) return;
  if (!args.scope) throw inputError(`Name the rule: scope with its target (${targets}), or rule_guid from get_controls.`);
  try {
    checkTargetArguments(args, surfaces);
  } catch (error) {
    throw inputError(errorText(error));
  }
}

export function changeResult(structured: Record<string, unknown>, lines: string[]) {
  return { content: [{ type: 'text' as const, text: lines.join('\n') }], structuredContent: structured };
}

export type ChangeResult = ReturnType<typeof changeResult>;

export function targetView(target: ResolvedTarget) {
  return {
    scope: target.scope,
    ...(target.scope !== 'account' ? { target: target.target } : {}),
    ...(target.targetName ? { targetName: target.targetName } : {}),
    ...(target.thisConnection ? { thisConnection: true } : {}),
  };
}

export function nextLine(nextAction: { tool: string; arguments: Record<string, unknown>; reason: string } | undefined): string[] {
  return nextAction ? ['', `**Next:** \`${nextAction.tool}\` with ${jsonSpan(nextAction.arguments)}. ${nextAction.reason}`] : [];
}

export function bullets(warnings: string[], notes: string[]): string[] {
  const all = [...warnings.map(warning => `Warning: ${warning}`), ...notes];
  return all.length > 0 ? ['', ...all.map(line => `- ${line}`)] : [];
}

function refusedResult(kind: RuleKind, action: string, workspace: ControlsWorkspace, keyAccess?: KeyAccess): ChangeResult {
  const message = cannotChangeText(workspace, `${CONTROLS_PAGES[kind].name} rules`, kind, keyAccess);
  return changeResult({
    action,
    outcome: 'refused' satisfies Outcome,
    workspace: { kind: workspace.kind, canManage: false },
    before: null,
    after: null,
    warnings: [],
    notes: [],
    message,
    dashboardUrl: controlsPageUrl(kind, workspace),
  }, ['## Not changed', '', message]);
}

/** Reads a kind's rules for a change and makes it, or says that this connection may not or cannot change them. */
export async function withRules<L extends RulesOf<RuleBase>>(
  kind: RuleKind,
  action: string,
  read: () => Promise<L>,
  change: (list: L) => Promise<ChangeResult>,
  signal: AbortSignal,
): Promise<ChangeResult> {
  let list: L;
  try {
    list = await read();
  } catch (error) {
    if (signal.aborted) throw error;
    // A key that may not even read the rules may not change them.
    const refusal = keyAccessRefusal(error);
    if (refusal) return refusedResult(kind, action, { kind: 'unknown' }, refusal.level);
    throw isUnknownRoute(error) ? new Error(previewMissingText(kind)) : readFailure(`The ${CONTROLS_PAGES[kind].name} rules`, error);
  }
  // Wiro says whether it would take a change from this connection: a member, or a Run Access key, gets the refusal here.
  if (list.workspace.canManage === false) return refusedResult(kind, action, list.workspace, list.caller?.keyAccess);
  // List's caller came in the same Wiro API release as the change summaries: without it there is no change.
  if (!list.caller) throw new Error(previewMissingText(kind, list.workspace));
  return change(list);
}

export interface LocatedRule<R extends RuleBase> {
  target: ResolvedTarget;
  existing: R | null;
}

/** The rule a call names: from rule_guid, or from the scope and its target. One rule per scope and target. */
export async function locateRule<R extends RuleBase>(
  client: WiroClient,
  args: RuleArgs,
  list: RulesOf<R>,
  signal: AbortSignal,
): Promise<LocatedRule<R> | string> {
  if (args.rule_guid) {
    const rule = list.rules.find(candidate => candidate.guid === args.rule_guid);
    if (!rule) return `No rule with rule_guid ${quotedSpan(args.rule_guid)} is in this workspace.`;
    const fields = (['member', 'project', 'surface', 'agent'] as const).filter(field => args[field] !== undefined);
    const conflict = (args.scope !== undefined && args.scope !== rule.scope)
      || fields.some(field => field !== rule.scope
        || (!sameId(String(args[field]).trim(), rule.target) && !sameId(String(args[field]).trim(), rule.targetName ?? '')));
    if (conflict) {
      throw inputError(`rule_guid already names the rule for ${targetText(rule, list.workspace.kind)}: leave out scope and its target, or name the same ones.`);
    }
    return {
      target: {
        scope: rule.scope,
        target: rule.target,
        ...(rule.targetName ? { targetName: rule.targetName } : {}),
        thisConnection: isThisConnection(rule.scope, rule.target, list.caller),
      },
      existing: rule,
    };
  }
  let target: ResolvedTarget;
  try {
    target = await resolveTarget(client, { ...args, scope: args.scope as ControlScope }, list, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    throw inputError(errorText(error));
  }
  const existing = list.rules.find(rule => rule.scope === target.scope && sameId(rule.target, target.target)) ?? null;
  if (!target.targetName && existing?.targetName) target.targetName = existing.targetName;
  return { target, existing };
}

/** The rule a set names. Only a rule_guid can name none, since a new target gets a new rule. */
export async function locateForSet<R extends RuleBase>(
  client: WiroClient,
  args: RuleArgs,
  list: RulesOf<R>,
  signal: AbortSignal,
): Promise<LocatedRule<R>> {
  const located = await locateRule(client, args, list, signal);
  if (typeof located === 'string') throw inputError(`${located} get_controls lists the rules with their guids.`);
  return located;
}

/** The whole wallet's rule, for a change of a narrower one; undefined for the wallet's own. */
export function accountRule<R extends RuleBase>(target: Pick<RuleBase, 'scope'>, list: RulesOf<R>): R | undefined {
  return target.scope === 'account' ? undefined : list.rules.find(rule => rule.scope === 'account');
}

/** A set of a rule that holds one value, ready to be shown and saved. */
export interface ValueChange<R extends RuleBase> {
  target: ResolvedTarget;
  before: R | null;
  /** The rule once it is saved. */
  after: R;
  /** What Wiro's Set takes besides the scope and the target. */
  body: Record<string, unknown>;
  /** The tool's own arguments for the same. */
  arguments: Record<string, unknown>;
  /** The summary's words for a target without a rule. */
  noRule: string;
  /** The rule already is what a confirmed call asks for: it is saved again as it is, with nothing new to show first. */
  again?: boolean;
  /** Lines of the summary after the rule before and after, and what they add to the structured result. */
  lines: string[];
  structured: Record<string, unknown>;
  warnings: string[];
  notes: string[];
}

/** Shows what a set changes, or saves it when the call repeats that summary. `saved` reads what Set answered. */
export async function setValueRule<R extends RuleBase>(
  client: WiroClient,
  shown: ShownRule<R>,
  args: RuleArgs,
  list: RulesOf<R>,
  change: ValueChange<R>,
  saved: (answer: Record<string, unknown>) => Pick<ValueChange<R>, 'after' | 'lines' | 'structured' | 'warnings' | 'notes'>,
  signal: AbortSignal,
): Promise<ChangeResult> {
  const { kind } = shown;
  const { tool, route } = KINDS[kind];
  const { name } = CONTROLS_PAGES[kind];
  const { workspace } = list;
  const { target, before } = change;
  const covers = targetText(target, workspace.kind);
  const body = { scope: target.scope, target: target.target, ...change.body };
  const version = versionOf(before);
  const id = summaryId(client, { tool, action: 'set', ...body, version });
  const structured = {
    action: 'set',
    workspace: { kind: workspace.kind, canManage: true },
    target: targetView(target),
    before: before ? shown.view(before) : null,
    dashboardUrl: controlsPageUrl(kind, workspace),
  };
  const state = change.again ? 'confirmed' : confirmState(args, version, id);
  if (state !== 'confirmed') {
    const changedSinceSummary = state === 'changed';
    const lead = confirmLead(state, 'rule');
    const nextAction = {
      tool,
      arguments: {
        action: 'set',
        scope: target.scope,
        ...targetArgument(target.scope, target.target),
        ...change.arguments,
        confirm: true,
        updated_at: version,
        summary_id: id,
      },
      reason: ASK_REASON,
    };
    return changeResult({
      ...structured,
      outcome: 'preview' satisfies Outcome,
      after: shown.view(change.after),
      ...change.structured,
      ...(changedSinceSummary ? { changedSinceSummary: true } : {}),
      warnings: change.warnings,
      notes: change.notes,
      message: lead ?? `${before ? 'Change the' : 'Set a'} rule for ${covers} to: ${shown.words(change.after)}? Nothing has changed yet.`,
      nextAction,
    }, [
      changedSinceSummary
        ? '## The rule changed since the summary (nothing saved)'
        : `## ${before ? 'Change' : 'Set'} a ${name} rule? (nothing changed yet)`,
      '',
      ...(lead ? [lead, ''] : []),
      `**Rule for:** ${covers}`,
      `**Before:** ${before ? shown.words(before) : change.noRule}`,
      `**After:** ${shown.words(change.after)}`,
      ...change.lines,
      ...bullets(change.warnings, change.notes),
      '',
      SHOW_IT,
      ...nextLine(nextAction),
    ]);
  }

  let answer: ApiEnvelope;
  try {
    answer = requireApiSuccess(await client.post<ApiEnvelope>(`${route}/Set`, body, signal), 'The rule could not be saved.');
  } catch (error) {
    if (signal.aborted) throw error;
    throw changeFailure(error, kind, SET_UNKNOWN, workspace);
  }
  const done = saved(answer as unknown as Record<string, unknown>);
  return changeResult({
    ...structured,
    outcome: 'saved' satisfies Outcome,
    after: shown.view(done.after),
    ...done.structured,
    warnings: done.warnings,
    notes: done.notes,
    message: `Saved the rule for ${covers}: ${shown.words(done.after)}.`,
  }, [
    `## ${name} rule saved`,
    '',
    `**Rule for:** ${covers}`,
    `**Now:** ${shown.words(done.after)}`,
    ...done.lines,
    ...bullets(done.warnings, done.notes),
  ]);
}

/** The result of a set that asks for what the rule already is. */
export function unchangedRule<R extends RuleBase>(
  shown: ShownRule<R>,
  action: string,
  list: RulesOf<R>,
  target: ResolvedTarget,
  rule: R,
  notes: string[] = [],
): ChangeResult {
  const { workspace } = list;
  const message = `The rule for ${targetText(target, workspace.kind)} already reads: ${shown.words(rule)}. ${NOTHING_CHANGED}`;
  return changeResult({
    action,
    outcome: 'unchanged' satisfies Outcome,
    workspace: { kind: workspace.kind, canManage: true },
    target: targetView(target),
    before: shown.view(rule),
    after: shown.view(rule),
    warnings: [],
    notes,
    message,
    dashboardUrl: controlsPageUrl(shown.kind, workspace),
  }, ['## Nothing to change', '', message, ...bullets([], notes)]);
}

/** What a removal means: said before the yes, said once it is done, and said both times. */
export interface Removal {
  before: string;
  after: string;
  notes: string[];
}

/** Shows what removing a rule changes, or removes it when the call repeats that summary. */
export async function removeRule<R extends RuleBase>(
  client: WiroClient,
  shown: ShownRule<R>,
  args: RuleArgs,
  list: RulesOf<R>,
  removal: (rule: R) => Removal,
  signal: AbortSignal,
): Promise<ChangeResult> {
  const { kind } = shown;
  const { tool, route } = KINDS[kind];
  const { name } = CONTROLS_PAGES[kind];
  const { workspace } = list;
  const dashboardUrl = controlsPageUrl(kind, workspace);
  const located = await locateRule(client, args, list, signal);
  const nothing = (text: string) => changeResult({
    action: 'remove',
    outcome: 'unchanged' satisfies Outcome,
    workspace: { kind: workspace.kind, canManage: true },
    ...(typeof located === 'string' ? {} : { target: targetView(located.target) }),
    before: null,
    after: null,
    warnings: [],
    notes: [],
    message: text,
    dashboardUrl,
  }, ['## Nothing to remove', '', text]);
  if (typeof located === 'string') return nothing(`${located} It may be removed already; get_controls lists the rules. ${NOTHING_CHANGED}`);
  const rule = located.existing;
  const covers = targetText(located.target, workspace.kind);
  if (!rule) return nothing(`There is no rule for ${covers}, so there is nothing to remove. ${NOTHING_CHANGED}`);
  if (!rule.guid) throw inputError(`Wiro did not give this rule's guid, so it cannot be removed here. It can be removed on the ${name} page of the Wiro dashboard.`);

  // The rule that still applies once this one is gone: the whole wallet's.
  const account = accountRule(rule, list);
  const words = removal(rule);
  const notes = [
    ...(account ? [`The rule for ${wholeWallet(workspace.kind)} still applies: ${shown.words(account)}.`] : []),
    ...words.notes,
  ];
  const version = versionOf(rule);
  const id = summaryId(client, { tool, action: 'remove', guid: rule.guid, version });
  const state = confirmState(args, version, id);
  if (state !== 'confirmed') {
    const changedSinceSummary = state === 'changed';
    const lead = confirmLead(state, 'rule');
    const nextAction = {
      tool,
      arguments: { action: 'remove', rule_guid: rule.guid, confirm: true, updated_at: version, summary_id: id },
      reason: ASK_REASON,
    };
    const previewNotes = [words.before, ...notes];
    return changeResult({
      action: 'remove',
      outcome: 'preview' satisfies Outcome,
      workspace: { kind: workspace.kind, canManage: true },
      target: targetView(located.target),
      before: shown.view(rule),
      after: null,
      ...(changedSinceSummary ? { changedSinceSummary: true } : {}),
      warnings: [],
      notes: previewNotes,
      message: lead ?? `Remove the rule for ${covers}? Nothing has changed yet.`,
      dashboardUrl,
      nextAction,
    }, [
      changedSinceSummary ? '## The rule changed since the summary (nothing removed)' : `## Remove a ${name} rule? (nothing changed yet)`,
      '',
      ...(lead ? [lead, ''] : []),
      `**Rule for:** ${covers}`,
      `**It reads:** ${shown.words(rule)}`,
      ...bullets([], previewNotes),
      '',
      SHOW_IT,
      ...nextLine(nextAction),
    ]);
  }

  try {
    requireApiSuccess(await client.post<ApiEnvelope>(`${route}/Remove`, { guid: rule.guid }, signal), 'The rule could not be removed.');
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ApiResultError && /rule not found in this workspace/i.test(error.message)) {
      return nothing(`The rule for ${covers} is not there any more: it was removed already. ${NOTHING_CHANGED}`);
    }
    throw changeFailure(error, kind, REMOVE_UNKNOWN, workspace);
  }
  const removedNotes = [words.after, ...notes];
  const message = `Removed the rule for ${covers}.`;
  return changeResult({
    action: 'remove',
    outcome: 'removed' satisfies Outcome,
    workspace: { kind: workspace.kind, canManage: true },
    target: targetView(located.target),
    before: shown.view(rule),
    after: null,
    warnings: [],
    notes: removedNotes,
    message,
    dashboardUrl,
  }, [`## ${name} rule removed`, '', message, ...bullets([], removedNotes)]);
}
