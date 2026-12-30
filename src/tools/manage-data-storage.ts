import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { errorResult, isPlainObject } from '../utils/api.js';
import {
  CONTROL_SCOPES,
  controlsPageUrl,
  isUnknownRoute,
  listText,
  sameId,
  SURFACES,
  targetText,
  whoCanChange,
  type ResolvedTarget,
} from '../utils/controls.js';
import { isLimitedKeyAccess, KEY_ACCESS_CHANGER, keyAccessCannot, keyAccessRefusal } from '../utils/key-access.js';
import { oneLine, quotedSpan } from '../utils/quoted-text.js';
import {
  changeOutputShape,
  changeResult,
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
  type ChangeResult,
  type Removal,
  type RuleArgs,
  type ShownRule,
} from '../utils/rule-change.js';
import {
  connectedStorageLines,
  connectedStorageSchema,
  connectedStorageView,
  connectText,
  COPIES_ARE_YOURS,
  coversAll,
  failingText,
  NO_STORAGE_RULES,
  readStorageList,
  SOME_STORAGE_RULES,
  STORAGE_COPIES,
  STORAGE_LOCATIONS,
  STORAGE_RULES_ADD_UP,
  storageRuleLine,
  storageRuleView,
  storageRuleViewSchema,
  storageRuleWords,
  toStorageRule,
  type ConnectedStorage,
  type StorageCopies,
  type StorageList,
  type StorageRule,
} from '../utils/value-rules.js';
import { strictInput } from './schemas.js';

const FILES_NOTE = 'It covers the files that runs are given and make, uploaded files, and the files agents make for a chat. It does not '
  + 'cover texts (prompts, answers and chats), files in the team chats and shared conversations of Wiro\'s own apps, files people '
  + 'send an agent in Telegram, Slack, Discord or another channel, covers, sample files or what is published on the Marketplace.';
const APPLIES_NOTE = 'It counts for files stored from now on, and a run takes the rules there are when it starts. Files that are there '
  + 'already stay where they are, with their links.';
const LINKS_NOTE = 'Links to files in Istanbul begin with https://api.wiro.ai (https://api.wiro.ai/v1/File/...) instead of '
  + 'https://cdn1.wiro.ai. A program that allows only cdn1.wiro.ai has to allow api.wiro.ai too.';
const COPYING_NOTE = 'A copy is made after the file is stored at Wiro. A storage that takes none stops nothing: its copies wait and are '
  + 'tried again for 7 days, and the Data Storage page and a mail say what is wrong.';
const PROCESSING_NOTE = 'The rule says where files are stored. A run is still processed where its model runs, and a model\'s provider '
  + 'gets what the run was given.';
const WITHOUT_RULE = 'on the Wiro CDN (Paris, France) with no copy, unless another rule covers them';

interface Args extends RuleArgs {
  action: 'list' | 'set' | 'remove';
  location?: (typeof STORAGE_LOCATIONS)[number];
  storage?: string | null;
  copies?: StorageCopies;
}

const { outcome, before, after, ...changeShape } = changeOutputShape(storageRuleViewSchema);
const outputSchema = z.object({
  action: z.enum(['list', 'set', 'remove']),
  ...changeShape,
  outcome: z.enum(['listed', ...outcome.options]).describe(`listed: the rules and the connected storages. ${outcome.description}`),
  before: before.optional(),
  after: after.optional(),
  rules: z.array(storageRuleViewSchema).optional().describe('With list: the workspace\'s Data Storage rules.'),
  storages: z.array(connectedStorageSchema).optional()
    .describe('With list: the storages of their own that people of the workspace connected.'),
}).loose();

/** Refusals that need no call: arguments that do not fit together. */
function checkArguments(args: Args): void {
  const values = (['location', 'storage', 'copies'] as const).some(field => args[field] !== undefined);
  if (args.action === 'list') {
    const named = (['scope', 'member', 'project', 'surface', 'agent', 'rule_guid'] as const).some(field => args[field] !== undefined);
    if (values || named) throw new Error('list shows every rule and every connected storage, and takes no other argument.');
    return;
  }
  if (args.action === 'remove' && values) throw inputError('remove deletes the rule and takes no location, storage or copies.');
  if (args.action === 'set' && !values) {
    throw inputError('set needs what the rule asks for: location (paris or istanbul), storage (a connected storage that gets a copy), or '
      + 'both. Ask the user when they did not say.');
  }
  checkRuleTarget(args);
}

/** How the texts and the structured results of this tool give a rule. */
function shownRule(list: StorageList): ShownRule<StorageRule> {
  return {
    kind: 'data-storage',
    view: rule => storageRuleView(rule, list, list.caller),
    words: rule => storageRuleWords(rule, list.storages),
  };
}

async function listRules(client: WiroClient, signal: AbortSignal): Promise<ChangeResult> {
  let list: StorageList;
  try {
    list = await readStorageList(client, signal);
  } catch (error) {
    if (signal.aborted) throw error;
    const refusal = keyAccessRefusal(error);
    if (refusal) throw new Error(`${keyAccessCannot(refusal.level, 'see Data Storage rules')} ${KEY_ACCESS_CHANGER}`);
    throw isUnknownRoute(error) ? new Error('The Data Storage rules cannot be shown right now.') : error;
  }
  const { caller, rules, storages, workspace } = list;
  const canManage = workspace.canManage === true;
  const dashboardUrl = controlsPageUrl('data-storage', workspace);
  const keyAccess = caller?.keyAccess;
  const readsOnly = isLimitedKeyAccess(keyAccess)
    ? `${keyAccessCannot(keyAccess, 'change Data Storage rules')} ${KEY_ACCESS_CHANGER}`
    : `This connection can only read these rules: ${whoCanChange(workspace.kind)} changes them.`;
  const notes = [...(rules.length > 0 ? [SOME_STORAGE_RULES] : []), COPIES_ARE_YOURS, connectText(workspace), ...(canManage ? [] : [readsOnly])];
  return changeResult({
    action: 'list',
    outcome: 'listed',
    workspace: { kind: workspace.kind, canManage },
    rules: rules.map(rule => storageRuleView(rule, list, caller)),
    storages: storages.map(connectedStorageView),
    warnings: [],
    notes,
    message: `${rules.length} Data Storage ${rules.length === 1 ? 'rule' : 'rules'} and ${storages.length} connected ${storages.length === 1 ? 'storage' : 'storages'}.`,
    dashboardUrl,
  }, [
    `## Data Storage rules (${rules.length})`,
    '',
    ...(rules.length === 0 ? [NO_STORAGE_RULES] : [...rules.map(rule => storageRuleLine(rule, list, caller)), '', SOME_STORAGE_RULES]),
    ...connectedStorageLines(list),
    ...(canManage ? [] : ['', readsOnly]),
    '',
    `Dashboard: ${dashboardUrl}`,
  ]);
}

/**
 * The connected storage a call names, by its guid or its name. What the call named is never repeated: a key that was
 * pasted in its place would be in the answer then.
 */
function storageNamed(value: string, { storages, workspace }: StorageList): ConnectedStorage {
  const text = oneLine(value);
  const found = [
    storages.filter(({ guid }) => sameId(guid, text)),
    storages.filter(({ name }) => name === text),
    storages.filter(({ name }) => name.toLowerCase() === text.toLowerCase()),
  ].find(matches => matches.length > 0) ?? [];
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw inputError(`${found.length} connected storages have this name: guids ${found.map(({ guid }) => quotedSpan(guid)).join(', ')}. `
      + 'Name the one you mean by its guid.');
  }
  const connected = storages.map(({ guid, name }) => `${quotedSpan(name)} (guid ${quotedSpan(guid)})`);
  throw inputError(`${connected.length > 0 ? `No connected storage has this name or guid. Connected: ${listText(connected)}.` : 'No storage is connected to this workspace.'} `
    + connectText(workspace));
}

/** Whether a storage gets of one rule all that another asks for. */
const copiesAsMuch = (rule: StorageRule, other: StorageRule) => rule.storageGuid === other.storageGuid
  && (rule.copies === 'all' || rule.copies === other.copies);

/** What a rule does not change, or not at once. */
function setWarnings(rule: StorageRule, storage: ConnectedStorage | undefined, list: StorageList): string[] {
  const { kind } = list.workspace;
  const warnings: string[] = [];
  const wider = list.rules.filter(candidate => coversAll(candidate, rule));
  const istanbul = wider.find(({ location }) => location === 'istanbul');
  if (rule.location === 'paris' && istanbul) {
    warnings.push(`The rule for ${targetText(istanbul, kind)} stores these files in Istanbul. Istanbul wins, so they are stored there `
      + 'while that rule is there.');
  }
  // What the wider rules do of this already: the location, the copy, or both.
  const places = rule.location === 'paris' ? [] : wider.filter(({ location }) => location === rule.location);
  const copies = rule.storageGuid ? wider.filter(candidate => copiesAsMuch(candidate, rule)) : [];
  if ((rule.location === 'paris' || places.length > 0) && (!rule.storageGuid || copies.length > 0)) {
    const doing = wider.filter(candidate => places.includes(candidate) || copies.includes(candidate));
    const names = listText(doing.map(candidate => targetText(candidate, kind)));
    warnings.push(doing.length === 1
      ? `The rule for ${names} already does this, so this rule changes nothing while that one is there.`
      : `The rules for ${names} already do this, so this rule changes nothing while they are there.`);
  }
  if (storage?.failing) {
    warnings.push(`The storage ${quotedSpan(storage.name)} ${failingText(storage)} Copies for it wait and are tried again for 7 days.`);
  }
  return warnings;
}

/** What becomes of the storage a rule names no more. */
function storageStays(rule: StorageRule, { storages }: StorageList): string {
  const storage = storages.find(({ guid }) => guid === rule.storageGuid);
  if (!storage) return 'The storage the rule named until now is no longer connected, so it got no copies any more.';
  return `The storage ${quotedSpan(storage.name)} stays connected, and copies that wait for it still go there.`;
}

/** What a rule means, for its summary. Once it is saved only the notes about the next files are said again. */
function setNotes(target: ResolvedTarget, before: StorageRule | null, rule: StorageRule, list: StorageList): { summary: string[]; saved: string[] } {
  const links = rule.location === 'istanbul' ? [LINKS_NOTE] : [];
  const left = before?.storageGuid && before.storageGuid !== rule.storageGuid ? [storageStays(before, list)] : [];
  const copies = [...left, ...(rule.storageGuid || left.length > 0 ? [COPIES_ARE_YOURS] : [])];
  const own = target.scope === 'account' || target.thisConnection ? ['It covers runs through this connection too.'] : [];
  return {
    summary: [
      FILES_NOTE,
      APPLIES_NOTE,
      ...links,
      ...(rule.storageGuid ? [COPYING_NOTE] : []),
      ...copies,
      STORAGE_RULES_ADD_UP,
      PROCESSING_NOTE,
      ...own,
    ],
    saved: [APPLIES_NOTE, ...links, ...copies, ...own],
  };
}

async function setRule(client: WiroClient, args: Args, list: StorageList, signal: AbortSignal) {
  const shown = shownRule(list);
  const wanted = args.storage ? storageNamed(args.storage, list).guid : undefined;
  const { target, existing } = await locateForSet(client, args, list, signal);
  // Wiro saves the whole rule, so what a call leaves out is sent as the rule has it: a new copy never moves the files, and
  // a new location never ends a copy.
  const location = args.location ?? existing?.location ?? 'paris';
  const storageGuid = args.storage === undefined ? existing?.storageGuid : wanted;
  if (storageGuid && !list.storages.some(({ guid }) => guid === storageGuid)) {
    throw inputError('The storage this rule names is not connected any more. Name another one with storage, or send null for no copy.');
  }
  const copies = storageGuid ? args.copies ?? (existing?.storageGuid ? existing.copies : 'all') : 'all';
  if (args.copies !== undefined && !storageGuid) {
    throw inputError('copies says which files a storage gets a copy of, so this rule needs one: name it with storage.');
  }
  if (location === 'paris' && !storageGuid) {
    throw inputError('Files are stored on the Wiro CDN (Paris, France) without a rule, so this rule would do nothing. Choose istanbul, a '
      + `storage that gets a copy, or both.${existing ? ' To take back what the rule does now, use action remove.' : ''}`);
  }
  if (existing && existing.location === location && existing.storageGuid === storageGuid && (!storageGuid || existing.copies === copies)) {
    return unchangedRule(shown, 'set', list, target, existing);
  }

  const after: StorageRule = {
    scope: target.scope,
    target: target.target,
    ...(target.targetName ? { targetName: target.targetName } : {}),
    location,
    ...(storageGuid ? { storageGuid } : {}),
    copies,
  };
  const warnings = setWarnings(after, list.storages.find(({ guid }) => guid === storageGuid), list);
  const notes = setNotes(target, existing, after, list);
  const nothingMore = { lines: [], structured: {} };
  return setValueRule(client, shown, args, list, {
    target,
    before: existing,
    after,
    body: { location, storageguid: storageGuid ?? null, copies },
    arguments: { location, storage: storageGuid ?? null, ...(storageGuid ? { copies } : {}) },
    noRule: `no rule, so these files are stored ${WITHOUT_RULE}`,
    ...nothingMore,
    warnings,
    notes: notes.summary,
  }, answer => ({
    after: (isPlainObject(answer.rule) ? toStorageRule(answer.rule) : null) ?? after,
    ...nothingMore,
    warnings,
    notes: notes.saved,
  }), signal);
}

/** What a removal means for the files, and for the storage the rule named. */
function removal(rule: StorageRule, list: StorageList): Removal {
  return {
    before: `Once it is removed, files are stored ${WITHOUT_RULE}.`,
    after: `From now on files are stored ${WITHOUT_RULE}.`,
    notes: [
      'Files that are there already stay where they are, with their links.',
      ...(rule.storageGuid ? [`${storageStays(rule, list)} ${COPIES_ARE_YOURS}`] : []),
    ],
  };
}

export function registerManageDataStorage(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'manage_data_storage',
    {
      title: 'Show and change Wiro Data Storage rules',
      description: 'Show and change the Data Storage rules of the connected project\'s workspace: where Wiro stores the files of its '
        + 'work, and which storage of the user\'s own (an S3 bucket or an SFTP server) gets a copy of them. list shows the rules and '
        + 'the connected storages. set makes or changes one target\'s rule: the whole wallet (account), one team member, one API key '
        + '(project), one way in (surface) or one agent. remove deletes it. location paris is the Wiro CDN in Paris, France, where '
        + 'files are without a rule; istanbul is Istanbul, Türkiye, and links to files there begin with https://api.wiro.ai. A rule '
        + `counts for files stored from then on. ${COPIES_ARE_YOURS} Only a person connects, changes, tries or disconnects a storage, `
        + 'at https://wiro.ai/panel/controls/data-storage. No tool does, and none takes an access key, a password or a private key. '
        + 'If the user offers one here, refuse it, say why (a chat keeps it and others may read it; that page keeps it encrypted and '
        + 'never shows it again) and send them there. Only the account owner, a team admin or the organization\'s owner can change '
        + 'rules; for anyone else set and remove change nothing. Without `confirm: true` set and remove return a change summary. Show '
        + 'it, wait for a clear yes, then repeat the call exactly as its nextAction shows. If the rule changed in between, or the call '
        + 'asks for anything else, nothing is saved and a new summary comes back.',
      inputSchema: strictInput({
        action: z.enum(['list', 'set', 'remove'])
          .describe('list shows every rule and every connected storage. set makes or changes the target\'s rule, remove deletes it.'),
        scope: z.enum(CONTROL_SCOPES).optional()
          .describe('Whose files the rule covers: account (the whole wallet), member (one team member), project (one API key), surface (one way in) or agent (one deployed agent). set and remove need it unless rule_guid names the rule.'),
        ...TARGET_ARGUMENTS,
        surface: z.enum(SURFACES).optional().describe(EVERY_SURFACE),
        agent: z.string().trim().min(1).max(200).optional()
          .describe('Scope agent: the deployed agent, by name or guid.'),
        location: z.enum(STORAGE_LOCATIONS).optional()
          .describe('With set: where the files are stored. paris is the Wiro CDN in Paris, France, where they are without a rule. istanbul is Istanbul, Türkiye. Left out, a rule that is there keeps its location, and a new one gets paris.'),
        storage: z.string().trim().min(1).max(200).nullable().optional()
          .describe('With set: the connected storage that gets a copy, by its name or guid from list, or null for no copy. Left out, a rule that is there keeps its own. Never an access key, a password or an address: a person connects a storage on wiro.ai.'),
        copies: z.enum(STORAGE_COPIES).optional()
          .describe('With set and a storage: what is copied. all is every file, given or made; outputs is the files that are made. Left out, a rule that is there keeps its own, and a new one gets all.'),
        ...CONFIRM_ARGUMENTS,
      }, `${connectText()} Refuse one that is offered in the chat.`),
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
        const { action } = args;
        checkArguments(args);
        if (action === 'list') return await listRules(client, extra.signal);
        return await withRules('data-storage', action, () => readStorageList(client, extra.signal), list => (action === 'remove'
          ? removeRule(client, shownRule(list), args, list, rule => removal(rule, list), extra.signal)
          : setRule(client, args, list, extra.signal)), extra.signal);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
