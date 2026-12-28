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
  PII_RULE_SCOPES,
  PII_RULE_SURFACES,
  piiRuleView,
  piiRuleViewSchema,
  piiRuleWords,
  readPiiList,
  toPiiRule,
  type PiiRule,
} from '../utils/value-rules.js';
import { strictInput } from './schemas.js';

/** The one level a rule can ask for. */
const LEVEL = 'ai';

const DRAWN_WARNING = 'A model that makes pictures, video or sound may draw or say a placeholder, such as [PERSON_1], in place '
  + 'of a name.';
const HIDES_NOTE = 'Names, email addresses, phone numbers, ID and card numbers and addresses reach the model as placeholders '
  + 'such as [PERSON_1]. Wiro keeps the values, so a text answer comes back with them.';
const APPLIES_NOTE = 'It counts for runs that start from now on. A run that asks for "off" or for nothing runs at level ai; one '
  + 'that asks for "client" or "live" keeps that level.';
const COVERS_NOTE = 'It covers text models, and other models with a field for longer text, such as an image model\'s prompt; a '
  + 'model without one runs as before. Files are not checked. It does not cover deployed agents, Studio, the Workflow Agent or '
  + 'workflows; a deployed agent has a PII Protection setting of its own.';
const NO_RULE = 'a run hides personal data only when its own request asks for it';

interface Args extends RuleArgs {
  action: 'set' | 'remove';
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
  if (existing) return unchangedRule(shown, 'set', list, target, existing);

  const after: PiiRule = { scope: target.scope, target: target.target, ...(target.targetName ? { targetName: target.targetName } : {}), level: LEVEL };
  const warnings = accountRule(target, list)
    ? [`The rule for ${wholeWallet(list.workspace.kind)} already covers these runs, so this rule changes nothing while that one is there.`]
    : [DRAWN_WARNING];
  const notes = [
    HIDES_NOTE,
    APPLIES_NOTE,
    COVERS_NOTE,
    ...(target.scope === 'account' || target.thisConnection ? ['It covers runs through this connection too.'] : []),
  ];
  const lines = { lines: [], structured: {}, warnings, notes };
  return setValueRule(client, shown, args, list, {
    target,
    before: null,
    after,
    body: { level: LEVEL },
    arguments: {},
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
      description: 'Change one PII Protection rule of the connected project\'s workspace. A rule makes every run it covers '
        + 'hide personal data (names, email addresses, phone numbers, ID and card numbers, addresses) in its text from the AI '
        + 'model, whatever the run itself asks for: the runs of the whole wallet (account), of one team member, of one API '
        + 'key (project) or of one way in (surface), on text models and models whose form has a textarea. set makes a '
        + 'target\'s rule, remove deletes it. Runs of agents, Studio, the Workflow Agent and workflows are not covered; for '
        + 'one run use run_model\'s `pii_protection` instead. Only the account owner, a team admin or the organization\'s '
        + 'owner can change rules; for anyone else this changes nothing. Without `confirm: true` it returns a change '
        + 'summary. Show it, wait for a clear yes, then repeat the call exactly as its nextAction shows. If the rule changed '
        + 'in between, or the call asks for anything else, nothing is saved and a new summary comes back.',
      inputSchema: strictInput({
        action: z.enum(['set', 'remove'])
          .describe('set makes the target\'s rule, remove deletes it.'),
        scope: z.enum(PII_RULE_SCOPES).optional()
          .describe('Whose runs the rule covers: account (the whole wallet), member (one team member), project (one API key) or surface (one way in). Needed unless rule_guid names the rule.'),
        ...TARGET_ARGUMENTS,
        surface: z.enum(PII_RULE_SURFACES).optional()
          .describe('Scope surface: web (the dashboard), api (an API key), mcp (this server, hosted at mcp.wiro.ai or run yourself), llm-gateway, extension or apps (Wiro\'s own apps).'),
        ...CONFIRM_ARGUMENTS,
      }, 'A rule has one level, ai, so there is none to give, and a deployed agent has a PII Protection setting of its own.'),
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
        return await withRules('pii-protection', args.action, () => readPiiList(client, extra.signal), list => (args.action === 'remove'
          ? removeRule(client, shownRule(list), args, list, removal, extra.signal)
          : setRule(client, args, list, extra.signal)), extra.signal);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
