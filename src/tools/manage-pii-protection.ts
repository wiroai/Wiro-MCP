import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import { errorResult, isPlainObject } from '../utils/api.js';
import { wholeWallet, type RulesOf } from '../utils/controls.js';
import {
  accountRule,
  changeOutputShape,
  checkRuleTarget,
  CONFIRM_ARGUMENTS,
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
  atLeastLevel,
  coversSite,
  PII_RULE_LEVELS,
  PII_RULE_SCOPES,
  PII_RULE_SURFACES,
  piiRuleView,
  piiRuleViewSchema,
  piiRuleWords,
  readPiiList,
  toPiiRule,
  type PiiRule,
  type PiiRuleLevel,
} from '../utils/value-rules.js';
import { strictInput } from './schemas.js';

const HIDES = 'Names, email addresses, phone numbers, ID and card numbers and addresses reach the model as placeholders such as [PERSON_1].';
/** What each level does with the values it hides. */
const KEEPS: Record<PiiRuleLevel, string> = {
  ai: 'Wiro keeps the values, so the answer comes back with them.',
  client: 'On wiro.ai the values stay in the browser they were typed in: Wiro keeps none, and the answers show them in that browser only. A run from anywhere else goes at level ai, and Wiro keeps its values.',
  live: 'On wiro.ai the values stay in the browser they were typed in, and only while the page is open: after a reload the answers show the placeholders. A run from anywhere else goes at level ai, and Wiro keeps its values.',
};
const APPLIES_NOTE = 'It counts for text model runs that start from now on. A run that asks for a lower level, or for nothing, runs at the '
  + 'rule\'s level; one that asks for a higher level keeps it.';
const COVERS_NOTE = 'It covers text models (LLMs) only: any other model, such as one that makes pictures, video or sound, gets its '
  + 'prompt as it was written. It does not cover deployed agents, Studio, the Workflow Agent or workflows; a deployed agent has '
  + 'a PII Protection setting of its own. Files are not checked.';
const NO_RULE = 'a run hides personal data only when its own request asks for it';

interface Args extends RuleArgs {
  action: 'set' | 'remove';
  level?: PiiRuleLevel;
}

const outputSchema = z.object({
  action: z.enum(['set', 'remove']),
  ...changeOutputShape(piiRuleViewSchema),
}).loose();

/** How the texts and the structured results of this tool give a rule. */
function shownRule({ caller }: RulesOf<PiiRule>): ShownRule<PiiRule> {
  return { kind: 'pii-protection', view: rule => piiRuleView(rule, caller), words: piiRuleWords };
}

async function setRule(client: WiroClient, args: Args, list: RulesOf<PiiRule>, signal: AbortSignal) {
  const shown = shownRule(list);
  const { target, existing } = await locateForSet(client, args, list, signal);
  // Left out, a rule that is there keeps its level: a set without one never lowers it.
  const level = args.level ?? 'ai';
  if (existing && (args.level === undefined || existing.level === level)) return unchangedRule(shown, 'set', list, target, existing);
  if (level !== 'ai' && !coversSite(target)) {
    throw inputError(`At level ${level} the person's own browser keeps the values, so it is for scope account, scope member or surface web. `
      + 'A rule for this target can only be at level ai. A program that keeps the values itself asks for the level in its own request.');
  }

  const after: PiiRule = { scope: target.scope, target: target.target, ...(target.targetName ? { targetName: target.targetName } : {}), level };
  const wallet = accountRule(target, list);
  const warnings = wallet && atLeastLevel(wallet.level, level)
    ? [`The rule for ${wholeWallet(list.workspace.kind)} already covers these runs, so this rule changes nothing while that one is there.`]
    : [];
  const notes = [
    `${HIDES} ${KEEPS[level]}`,
    APPLIES_NOTE,
    COVERS_NOTE,
    ...(target.scope === 'account' || target.thisConnection ? ['It covers runs through this connection too.'] : []),
  ];
  const lines = { lines: [], structured: {}, warnings, notes };
  return setValueRule(client, shown, args, list, {
    target,
    before: existing ?? null,
    after,
    body: { level },
    arguments: { level },
    noRule: `no rule, so ${NO_RULE}`,
    ...lines,
  }, answer => ({ after: (isPlainObject(answer.rule) ? toPiiRule(answer.rule) : null) ?? after, ...lines }), signal);
}

function removal(): Removal {
  return {
    before: `Once it is removed, ${NO_RULE}, unless another rule covers it.`,
    after: `From now on ${NO_RULE}, unless another rule covers it.`,
    notes: [],
  };
}

export function registerManagePiiProtection(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'manage_pii_protection',
    {
      title: 'Change a Wiro PII Protection rule',
      description: 'Change one PII Protection rule of the connected project\'s workspace. A rule makes every text model run '
        + 'it covers hide personal data (names, email addresses, phone numbers, ID and card numbers, addresses) from the AI '
        + 'model at the rule\'s level or higher, whatever the run itself asks for: the runs of the whole wallet (account), of one team '
        + 'member, of one API key (project) or of one way in (surface). set makes or changes a target\'s rule, remove deletes it. Runs of other models, '
        + 'such as image models, and those of agents, Studio, the Workflow Agent and workflows are not covered; for one run '
        + 'use run_model\'s `pii_protection` instead. Only the account owner, a team admin or the organization\'s owner can '
        + 'change rules; for anyone else this changes nothing. Without `confirm: true` it returns a change summary. Show '
        + 'it, wait for a clear yes, then repeat the call exactly as its nextAction shows. If the rule changed in between, '
        + 'or the call asks for anything else, nothing is saved and a new summary comes back.',
      inputSchema: strictInput({
        action: z.enum(['set', 'remove'])
          .describe('set makes or changes the target\'s rule, remove deletes it.'),
        scope: z.enum(PII_RULE_SCOPES).optional()
          .describe('Whose runs the rule covers: account (the whole wallet), member (one team member), project (one API key) or surface (one way in). Needed unless rule_guid names the rule.'),
        ...TARGET_ARGUMENTS,
        surface: z.enum(PII_RULE_SURFACES).optional()
          .describe('Scope surface: web (the dashboard), api (an API key), mcp (this server, hosted at mcp.wiro.ai or run yourself), llm-gateway, extension or apps (Wiro\'s own apps).'),
        level: z.enum(PII_RULE_LEVELS).optional()
          .describe('set only: the lowest level a covered run takes. ai (Hide from AI, the default): the model gets placeholders and Wiro keeps the values for the answer. client (This Browser Only): the values stay in the person\'s own browser. live (Live Only): they show only while the page is open. client and live count on wiro.ai only, so they are for scope account, scope member and surface web; a run from anywhere else goes at ai under such a rule. Left out, a rule that is there keeps its level.'),
        ...CONFIRM_ARGUMENTS,
      }, 'A deployed agent has a PII Protection setting of its own.'),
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
        checkRuleTarget(args, 'member, project or surface', PII_RULE_SURFACES);
        if (args.action === 'remove' && args.level !== undefined) throw inputError('remove deletes the rule and takes no level.');
        return await withRules('pii-protection', args.action, () => readPiiList(client, extra.signal), list => (args.action === 'remove'
          ? removeRule(client, shownRule(list), args, list, removal, extra.signal)
          : setRule(client, args, list, extra.signal)), extra.signal);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
