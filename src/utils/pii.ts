/**
 * PII Protection: Wiro hides personal data (names, email addresses, phone numbers, ID and card numbers, addresses) in a
 * text model's run or in a message to an agent before the AI model reads it, and the answer comes back with the real
 * values. These are the words for the tools' inputs and the note a result gets when it was on.
 */

export const RUN_PII_DESCRIPTION = 'PII Protection, text models (LLMs) only: true hides personal data (names, email '
  + 'addresses, phone numbers, ID and card numbers, addresses) in the text parameters, messages and tool outputs from '
  + 'the model, which reads a placeholder such as [PERSON_1] for each value; the answer you read back carries the real '
  + 'values. Files are not checked. Send it on every turn: a turn that ended with tool calls is continued with it '
  + 'again, as its nextAction shows. Leave it out for a plain run; any other model refuses true.';

export const AGENT_PII_DESCRIPTION = 'PII Protection for this message: true hides personal data (names, email '
  + 'addresses, phone numbers, ID and card numbers, addresses) in it from the agent\'s AI model, which reads a '
  + 'placeholder such as [PERSON_1] for each value; the reply you read back carries the real values. false sends it '
  + 'as typed. Leave it out for the agent\'s own setting (off for Studio and the Workflow Agent). An agent set to '
  + 'protect every message protects this one whatever you pass. Attachments are not checked.';

/** The note for a result whose request Wiro answered with PII Protection on; undefined when it was off. */
export function piiProtectionNote(answer: unknown, reader: 'model' | 'agent'): string | undefined {
  if (!answer || typeof answer !== 'object') return undefined;
  const fields = answer as Record<string, unknown>;
  if (fields.piiprotection !== true) return undefined;
  const who = reader === 'model' ? 'the model' : 'the agent\'s AI model';
  const count = typeof fields.piimasked === 'number' && Number.isInteger(fields.piimasked) && fields.piimasked > 0
    ? fields.piimasked
    : 0;
  const first = count > 0
    ? `PII Protection was on: ${who} read ${count} placeholder${count === 1 ? '' : 's'} in place of personal data, `
      + 'and what you read back carries the real values.'
    : `PII Protection was on: Wiro found no personal data to hide from ${who}.`;
  const warning = typeof fields.piiwarning === 'string' ? fields.piiwarning.trim() : '';
  return warning ? `${first} ${warning}` : first;
}
