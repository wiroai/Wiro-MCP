/**
 * PII Protection: Wiro hides personal data (names, email addresses, phone numbers, ID and card numbers, addresses) in a
 * text model's run or in a message to an agent before the AI model reads it. A request names its level:
 *   - off: nothing is hidden.
 *   - ai: the model reads placeholders, Wiro keeps the values, and the answer comes back with the real values.
 *   - client and live: the model reads placeholders and Wiro keeps no value. The answer holds the placeholders, and
 *     Wiro hands the values it found back once, in the answer to the request (piiadded), for the caller to keep. Here
 *     the two work the same: this server keeps nothing, so the values are listed in the result's note.
 * These are the words for the tools' inputs and the note a result gets when a level above off applied.
 */

export const PII_LEVELS = ['off', 'ai', 'client', 'live'] as const;
export type PiiLevel = (typeof PII_LEVELS)[number];

export const isPiiLevel = (value: unknown): value is PiiLevel =>
  typeof value === 'string' && (PII_LEVELS as readonly string[]).includes(value);
export const isProtectedPiiLevel = (value: unknown): value is Exclude<PiiLevel, 'off'> =>
  isPiiLevel(value) && value !== 'off';

const LEVELS = '"off" sends it as typed. "ai" hides personal data (names, email addresses, phone numbers, ID and '
  + 'card numbers, addresses) from the AI model, which reads a placeholder such as [PERSON_1] for each value; Wiro '
  + 'keeps the values, so what you read back carries them. "client" and "live" hide them from the model too, and '
  + 'Wiro keeps none of them: what you read back holds the placeholders, and this result lists each placeholder '
  + 'with its value once (later reads show the placeholders only).';

export const RUN_PII_DESCRIPTION = `PII Protection, for text models and models whose form has a textarea: ${LEVELS} Files are not checked. Send `
  + 'it on every turn: a turn that ended with tool calls is continued with the same level, as its nextAction shows. '
  + 'Leave it out for a plain run; any other model refuses a level above "off". A model that makes pictures, video or '
  + 'sound may draw or say a placeholder. A PII Protection rule of the workspace can raise a text model run that sends '
  + '"off" or nothing to "ai"; get_controls lists those rules.';

export const AGENT_PII_DESCRIPTION = `PII Protection for this message: ${LEVELS} Leave it out for the agent's own `
  + 'starting level ("off" for Studio and the Workflow Agent). A level below the lowest one the agent allows is '
  + 'raised to it. Attachments are not checked.';

export const WAIT_PII_DESCRIPTION = 'The pii_protection of the run_model call this task came from, so a turn that '
  + 'ended with tool calls is continued at the same level. Pass it as nextAction gives it.';

/** The values Wiro handed back for a request at client or live (piiadded), in the order it gave them. */
function handedBack(fields: Record<string, unknown>): Array<{ placeholder: string; value: string }> {
  if (!Array.isArray(fields.piiadded)) return [];
  return fields.piiadded.flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const { placeholder, value } = entry as Record<string, unknown>;
    return typeof placeholder === 'string' && typeof value === 'string' && placeholder && value
      ? [{ placeholder, value }]
      : [];
  });
}

/** The note for a result whose request Wiro answered at a level above off; undefined when it was off. */
export function piiProtectionNote(answer: unknown, reader: 'model' | 'agent'): string | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const fields = answer as Record<string, unknown>;
  const level = fields.piiprotection;
  if (!isProtectedPiiLevel(level)) return undefined;
  const who = reader === 'model' ? 'the model' : 'the agent\'s AI model';
  const count = typeof fields.piimasked === 'number' && Number.isInteger(fields.piimasked) && fields.piimasked > 0
    ? fields.piimasked
    : 0;
  const placeholders = `${count} placeholder${count === 1 ? '' : 's'}`;
  let first: string;
  if (count === 0) {
    first = `PII Protection was on (${level}): Wiro found no personal data to hide from ${who}.`;
  } else if (level === 'ai') {
    first = `PII Protection was on (ai): ${who} read ${placeholders} in place of personal data, and the text you read `
      + 'back carries the real values.';
  } else {
    const pairs = handedBack(fields);
    first = `PII Protection was on (${level}): ${who} read ${placeholders} in place of personal data, and Wiro kept `
      + 'none of the values, so what you read back holds the placeholders.'
      + (pairs.length ? ` They stand for: ${pairs.map((pair) => `${pair.placeholder} = ${pair.value}`).join('; ')}.` : '')
      + ' Later reads show the placeholders only.';
  }
  const warning = typeof fields.piiwarning === 'string' ? fields.piiwarning.trim() : '';
  return warning ? `${first} ${warning}` : first;
}
