import { TaskPollingError, WiroApiError } from '../client.js';

// Key Access: what a project's API key may call, set on the project's page by
// a person signed in to wiro.ai; no API key can change it. A Full Access key,
// like a signed-in session, is not limited by it. A Run Access key can find
// and run models and workflows and track its tasks. A Read Access key can find
// models, read prices and saved workflows, and read its own tasks and balance; it
// runs nothing. Wiro refuses
// any other call of a Run or Read Access key with HTTP 403 and a sentence that
// names the level. This module tells such a refusal apart and holds the
// sentences the tools share.

/** A project's Key Access, as Wiro names it. */
export type KeyAccess = 'full' | 'run' | 'read';

/** A Key Access that limits what the key may call. */
export type LimitedKeyAccess = Exclude<KeyAccess, 'full'>;

export function toKeyAccess(value: unknown): KeyAccess | undefined {
  return value === 'full' || value === 'run' || value === 'read' ? value : undefined;
}

export function isLimitedKeyAccess(value: KeyAccess | undefined): value is LimitedKeyAccess {
  return value === 'run' || value === 'read';
}

const NAMES: Record<KeyAccess, string> = {
  full: 'Full Access',
  run: 'Run Access',
  read: 'Read Access',
};

const SCOPES: Record<KeyAccess, string> = {
  full: 'this project\'s API key can do everything an API key can.',
  run: 'this project\'s API key can find and run models and workflows and track its tasks. It can\'t use agents or '
    + 'Studio, edit workflows, read transactions or change settings.',
  read: 'this project\'s API key can find models, read prices and saved workflows, and read its own tasks and balance. '
    + 'It can\'t run or change anything.',
};

/** Full Access, Run Access or Read Access. */
export function keyAccessName(level: KeyAccess): string {
  return NAMES[level];
}

/** The level and what it lets the key do, for a "Key Access:" line. */
export function keyAccessLine(level: KeyAccess): string {
  return `${NAMES[level]}: ${SCOPES[level]}`;
}

/** Who changes a project's Key Access: a person signed in to wiro.ai, on the project's page. */
export const KEY_ACCESS_CHANGER = 'Only someone signed in to wiro.ai can change the project\'s Key Access.';

/** "This project's API key has Run Access, so it can't <what>." */
export function keyAccessCannot(level: LimitedKeyAccess, what: string): string {
  return `This project's API key has ${NAMES[level]}, so it can't ${what}.`;
}

/** A call Wiro refused because of the project's Key Access. */
export interface KeyAccessRefusal {
  level: LimitedKeyAccess;
  /** Wiro's own sentence when it has one of the known forms, else this server's sentence naming the level. */
  sentence: string;
}

const REFUSAL_START = /^This project's API key has (Run|Read) access\b/i;
const MAX_SENTENCE = 400;
const ENDPOINT = String.raw`/[A-Za-z][A-Za-z0-9]*(?:/[A-Za-z0-9*_.-]+)*`;
const FIELD = String.raw`[A-Za-z][A-Za-z0-9 _.-]{0,63}`;
const SIGNED_IN = String.raw`A signed-in owner or admin can change the project's Key Access\.`;
// Wiro's sentences. Only these are shown as they come, so no other text of an answer reaches a message.
const KNOWN_SENTENCES = [
  String.raw`This project's API key has Run access: it can find and run models and track its tasks, but it can't call ${ENDPOINT}\.`,
  String.raw`This project's API key has Read access: it can find models, read prices and read its own tasks and balance, but it can't call ${ENDPOINT}\.`,
  String.raw`This project's API key has Run access, so it can't send ${FIELD}\.`,
  String.raw`This project's API key has Run access, so it can't upload a zip archive: upload its files one by one\.`,
].map(start => new RegExp(`^${start} ${SIGNED_IN}$`));

/** The messages of a refusal: each error message of its JSON body, then its own message without the status. */
function refusalMessages(error: WiroApiError): string[] {
  const messages: string[] = [];
  try {
    const parsed: unknown = JSON.parse(error.responseBody);
    const errors = typeof parsed === 'object' && parsed !== null ? (parsed as { errors?: unknown }).errors : undefined;
    for (const entry of Array.isArray(errors) ? errors : []) {
      const message = typeof entry === 'object' && entry !== null ? (entry as { message?: unknown }).message : undefined;
      if (typeof message === 'string') messages.push(message.trim());
    }
  } catch {
    // Not JSON: the message has the body's text.
  }
  messages.push(error.message.replace(/^Wiro API error \d+:\s*/, '').trim());
  return messages;
}

/**
 * The level and the sentence when Wiro refused a call because of the project's Key Access: HTTP 403 with a
 * message that starts "This project's API key has Run access" or "... Read access". A task wait's error counts
 * by the refusal that ended it. Undefined for any other error.
 */
export function keyAccessRefusal(error: unknown): KeyAccessRefusal | undefined {
  const cause = error instanceof TaskPollingError ? error.lastError : error;
  if (!(cause instanceof WiroApiError) || cause.status !== 403) return undefined;
  for (const message of refusalMessages(cause)) {
    const level = REFUSAL_START.exec(message)?.[1]?.toLowerCase();
    if (level !== 'run' && level !== 'read') continue;
    const known = message.length <= MAX_SENTENCE && KNOWN_SENTENCES.some(pattern => pattern.test(message));
    return { level, sentence: known ? message : `${keyAccessCannot(level, 'make this call')} ${KEY_ACCESS_CHANGER}` };
  }
  return undefined;
}
