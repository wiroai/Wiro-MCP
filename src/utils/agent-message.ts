import { z } from 'zod';
import { asString, isPlainObject, toNumber, truncate, unixToIso } from './api.js';
import { isWiroHostedFile, isWiroHostedUrl, listedAddress } from './media.js';
import { listedSetupCount, setupChangeSchema, setupChangesFromBlocks, setupNeedSchema, toSetupNext } from './agent-setup.js';
import {
  APPROVAL_ANSWERS,
  approvalResumeLabel,
  approvalResumeSchema,
  approvalSchema,
  approvalsFromBlocks,
  isApprovalResumeMetadata,
  toApprovalReply,
  toApprovalResume,
} from './agent-approvals.js';
import {
  AGENT_REPLY_LABEL,
  APPROVAL_LISTING_LABEL,
  APPROVAL_RESULT_LABEL,
  quotedBlock,
  quotedSpan,
  REPLY_FILES_LABEL,
  REPLY_LINKS_LABEL,
  SETUP_LISTING_LABEL,
  SETUP_RESULT_LABEL,
} from './quoted-text.js';

// One chat turn with a Wiro agent. Studio, the Workflow Agent and deployed
// agents share the same message row, so they share this projection. Rows are
// trimmed to what an assistant needs: tokens that grant live-stream access,
// the caller's own profile and internal metadata are dropped.

export const MESSAGE_TERMINAL_STATUSES = ['agent_end', 'agent_error', 'agent_cancel', 'agent_done'] as const;
export const MESSAGE_CANCELLABLE_STATUSES = ['agent_queue', 'agent_start', 'agent_output'] as const;
const MAX_MEDIA_URLS = 20;
const MAX_REPLY_LENGTH = 20_000;
// The line that opens Wiro's own record of a voice call.
const VOICE_CALL_PATTERN = /^\s*\u{1F4DE}\s*Incoming voice call:/u;
// An address inside a line of text ends at white space or at a character that
// closes a Markdown link or a tag.
const ADDRESS_IN_TEXT = /https?:\/\/[^\s<>()[\]{}"'`|\\^]+/gi;
// Sentence punctuation or Markdown emphasis right after an address.
const ADDRESS_TAIL = /[.,;:!?*_~]{1,16}$/;
// A tag and its attributes belong to markup the agent wrote, such as an email
// draft. An autolink like <https://...> is not a tag.
const HTML_TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>]*)?\/?>/gi;

export const messageStateSchema = z.enum(['submitted', 'running', 'completed', 'failed', 'cancelled']);

export const agentMessageSchema = z.object({
  messageId: z.string(),
  state: messageStateSchema,
  status: z.string(),
  kind: z.enum(['user_turn', 'agent_message', 'model_change', 'voice_call', 'setup_result', 'approval_resume']).optional()
    .describe('approval_resume: the turn Wiro started after a person allowed an action the agent asked about; its '
      + 'userText is that line, and its reply is the agent going on with the action.'),
  userText: z.string().optional(),
  reply: z.string().optional(),
  replyTruncated: z.boolean().optional(),
  mediaUrls: z.array(z.string()),
  toolsUsed: z.array(z.object({
    name: z.string(),
    status: z.string().optional()
      .describe('The call\'s status as the agent reported it: requested while it runs, then completed or error, or held '
        + '(a Connector action waiting for a person\'s approval), paused (refused while a person had Take Control of '
        + 'the agent\'s screen) or blocked (a Connector action refused because its permission is Block). A held, paused '
        + 'or blocked call did not run, and none of them failed.'),
  })),
  setupChanges: z.array(setupChangeSchema).optional()
    .describe('Setup changes the agent proposed in this reply. Nothing changes until the user approves one.'),
  listedSetupChanges: z.number().int().optional()
    .describe('Set on Wiro\'s own answer that lists the exact setup changes the agent proposed (in reply): how many '
      + 'it lists. Nothing is applied yet; a later "yes" (or "yes N") the user agreed to applies one.'),
  setupNext: z.array(setupNeedSchema).optional()
    .describe('Set on Wiro\'s own answer to a setup reply that leaves connectors to connect, when it is sent and when '
      + 'it is read later: each one with how it connects, key (its values), signin (a sign-in) or project (a Wiro '
      + 'project bound to the agent), as they stood when Wiro answered. connect_agent_connector connects each one; a '
      + 'reply never connects a signin or project one.'),
  approvals: z.array(approvalSchema).optional()
    .describe('Connector actions the agent asked a person to approve on this message, each with its request and '
      + 'state. A pending one did not run: answer_agent_approval answers it, only with the user\'s answer.'),
  approvalResume: approvalResumeSchema.optional()
    .describe('Set on the turn Wiro started after a person allowed an action: which card it goes on with.'),
  approvalAnswers: z.array(z.object({
    cardid: z.string(),
    messageguid: z.string(),
    action: z.enum(APPROVAL_ANSWERS),
    result: z.boolean(),
    code: z.string().optional().describe('Why Wiro did not take the answer, when result is false.'),
  })).optional()
    .describe('Set on Wiro\'s own answer to a reply that was only yes, always or no while an approval card waited: what '
      + 'it did with each card (allow once, always or decline). Empty when it answered nothing, such as while the '
      + 'agent was still replying or when it listed the cards instead.'),
  listedApprovals: z.number().int().optional()
    .describe('Set on Wiro\'s own listing of the approval cards such a reply could answer: how many it lists. Nothing ran '
      + 'yet; a later yes (or "yes N") the user agreed to allows one once.'),
  attachments: z.array(z.object({
    // A client that listed 2.13.0 or earlier refuses the whole answer for a null url or one more key here, so an empty
    // url is what marks a deleted file.
    url: z.string().describe('The file\'s address. Empty when the file was deleted: name says which file it was.'),
    name: z.string().optional(),
    type: z.string().optional(),
  }).loose()),
  model: z.string().optional(),
  aiUsageUsd: z.number().nullable().optional()
    .describe('What the turn\'s AI usage cost, in USD, once it is recorded. A deployed agent pays it from its plan\'s included usage first, then from the Wiro balance of its workspace.'),
  createdAt: z.string().optional(),
  endedAt: z.string().optional(),
  endReason: z.enum(['spend_limit', 'balance']).optional()
    .describe('Set on a voice call record when a spend limit was used up (spend_limit) or the wallet\'s balance ran out '
      + '(balance) during the call, which ended it.'),
});

export type AgentMessage = z.infer<typeof agentMessageSchema>;

/** Why a voice call ended, when a spend limit or the wallet's balance ended it. Other reasons are left out. */
function voiceCallEndReason(row: Record<string, unknown>): AgentMessage['endReason'] {
  const metadata = isPlainObject(row.metadata) ? row.metadata : {};
  const reason = asString(metadata.endReason);
  return reason === 'spend_limit' || reason === 'balance' ? reason : undefined;
}

/** A sentence for a voice call that a spend limit or the balance ended; empty for any other end. */
export function voiceCallEndText(reason: AgentMessage['endReason']): string {
  if (reason === 'spend_limit') return 'A spend limit was used up during the call, so it ended.';
  if (reason === 'balance') return 'The wallet\'s balance ran out during the call, so it ended.';
  return '';
}

export function isTerminalMessageStatus(status: unknown): boolean {
  return (MESSAGE_TERMINAL_STATUSES as readonly string[]).includes(String(status));
}

export function messageState(status: unknown): AgentMessage['state'] {
  switch (String(status)) {
    case 'agent_queue':
      return 'submitted';
    case 'agent_end':
    case 'agent_done':
      return 'completed';
    case 'agent_error':
      return 'failed';
    case 'agent_cancel':
      return 'cancelled';
    default:
      return 'running';
  }
}

interface TimelineBlock {
  type?: unknown;
  // Null on a setup or approval block, which carries its card in `setup` or `approval` instead.
  text?: unknown;
  setup?: unknown;
  approval?: unknown;
  toollabel?: unknown;
  toolstatus?: unknown;
  callindex?: unknown;
  contentindex?: unknown;
  blockid?: unknown;
}

function sortedBlocks(timeline: unknown): TimelineBlock[] {
  if (!Array.isArray(timeline)) return [];
  return (timeline.filter(isPlainObject) as TimelineBlock[])
    .map((block, index) => ({ block, index }))
    .sort((left, right) => {
      const call = (toNumber(left.block.callindex) ?? 0) - (toNumber(right.block.callindex) ?? 0);
      if (call !== 0) return call;
      const content = (toNumber(left.block.contentindex) ?? 0) - (toNumber(right.block.contentindex) ?? 0);
      if (content !== 0) return content;
      return left.index - right.index;
    })
    .map(entry => entry.block);
}

/** The final reply: response, else the answer blocks, else the streamed text. */
export function extractReply(row: Record<string, unknown>): string {
  const response = asString(row.response)?.trim();
  if (response) return response;
  const answer = sortedBlocks(row.timeline)
    .filter(block => block.type === 'answer' && typeof block.text === 'string')
    .map(block => block.text as string)
    .join('')
    .trim();
  if (answer) return answer;
  return asString(row.debugoutput)?.trim() ?? '';
}

/**
 * The addresses in a reply. A line that holds a single http(s) URL, optionally
 * prefixed with `MEDIA:`, goes in by its host. Inside other text, such as
 * "Image 1: <url>" or a Markdown link, only a file on Wiro's own hosts counts.
 * A page of the website stays in the reply, and so does an address inside an
 * HTML tag. A Wiro address that is not a clean file on its line, such as one
 * with punctuation after it, is read as text.
 */
function replyUrls(text: string): { media: string[]; links: string[] } {
  const media: string[] = [];
  const links: string[] = [];
  const add = (list: string[], url: string): void => {
    if (!list.includes(url) && list.length < MAX_MEDIA_URLS) list.push(url);
  };
  for (const rawLine of text.replace(HTML_TAG, ' ').split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^MEDIA\s*:\s*/i, '').replace(/^[`'"<(]+|[`'">)]{1,16}$/g, '');
    if (/^https?:\/\/\S+$/i.test(line)) {
      const address = listedAddress(line);
      if (address && !isWiroHostedUrl(address)) {
        add(links, address);
        continue;
      }
      if (address && isWiroHostedFile(address)) {
        add(media, address);
        continue;
      }
    }
    for (const [found] of line.matchAll(ADDRESS_IN_TEXT)) {
      const address = listedAddress(found.replace(ADDRESS_TAIL, ''));
      if (address && isWiroHostedFile(address)) add(media, address);
    }
  }
  return { media, links };
}

/** The reply's media: files on Wiro's own hosts, on a line of their own or in its text. */
export function extractMediaUrls(text: string): string[] {
  return replyUrls(text).media;
}

/** URL lines on any other host. They are shown as plain links, never as Wiro media. */
export function extractReplyLinks(text: string): string[] {
  return replyUrls(text).links;
}

function toolsUsed(timeline: unknown): AgentMessage['toolsUsed'] {
  return sortedBlocks(timeline)
    .filter(block => block.type === 'tool' && typeof block.toollabel === 'string')
    .map(block => ({
      name: block.toollabel as string,
      ...(typeof block.toolstatus === 'string' ? { status: block.toolstatus } : {}),
    }));
}

function setupChanges(timeline: unknown): NonNullable<AgentMessage['setupChanges']> {
  return setupChangesFromBlocks(sortedBlocks(timeline));
}

function attachments(value: unknown): AgentMessage['attachments'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isPlainObject)
    .filter(item => item.deleted === true || asString(item.url))
    .map(item => ({
      url: asString(item.url) ?? '',
      ...(typeof item.name === 'string' ? { name: item.name } : {}),
      ...(typeof item.type === 'string' ? { type: item.type } : {}),
    }));
}

export function messageKind(row: Record<string, unknown>): AgentMessage['kind'] {
  const metadata = isPlainObject(row.metadata) ? row.metadata : {};
  const type = asString(metadata.type) ?? '';
  if (type === 'model_change' || row.status === 'agent_done') return 'model_change';
  // Wiro answered the user's reply to a setup proposal itself; the agent took no turn.
  if (type === 'setup_result') return 'setup_result';
  // The turn Wiro started after a person allowed an action: its text is Wiro's prompt to the agent, not a person's.
  if (isApprovalResumeMetadata(metadata)) return 'approval_resume';
  if (type.startsWith('realtime_session') || type === 'voice_prep_completed') return 'voice_call';
  if (!asString(row.content) && (type === 'system' || type === 'subagent')) return 'agent_message';
  return 'user_turn';
}

/** Whether a text is the line that opens Wiro's own record of a voice call. */
export function isVoiceCallText(value: unknown): boolean {
  return typeof value === 'string' && VOICE_CALL_PATTERN.test(value);
}

/** Wiro's own voice call records, which are summarized without caller details. */
export function isVoiceCallRow(row: Record<string, unknown>): boolean {
  if (messageKind(row) === 'voice_call') return true;
  // Without its metadata a call is still Wiro's own row: no user text, and the
  // call line as the reply. A user or an agent writing a phone emoji is not one.
  return !asString(row.content)?.trim() && [row.response, row.debugoutput].some(isVoiceCallText);
}

export interface ToAgentMessageOptions {
  includeUserText?: boolean;
  /** Return the partial streamed text while the turn is still running. */
  includePartial?: boolean;
  /** A deployed agent's guid: a waiting approval card then carries the step that answers it. */
  agent?: string;
}

export function toAgentMessage(
  row: Record<string, unknown>,
  options: ToAgentMessageOptions = {},
): AgentMessage {
  const status = asString(row.status) ?? 'agent_queue';
  const terminal = isTerminalMessageStatus(status);
  if (isVoiceCallRow(row)) {
    // Every reader gets the same record: the id, status and times, nothing about the caller, and why it ended
    // when a spend limit or the balance ended it.
    const endReason = voiceCallEndReason(row);
    return {
      messageId: asString(row.guid) ?? '',
      state: messageState(status),
      status,
      kind: 'voice_call',
      mediaUrls: [],
      toolsUsed: [],
      attachments: [],
      ...(unixToIso(row.createdat) ? { createdAt: unixToIso(row.createdat) } : {}),
      ...(unixToIso(row.endedat) ? { endedAt: unixToIso(row.endedat) } : {}),
      ...(endReason ? { endReason } : {}),
    };
  }
  const fullReply = terminal || options.includePartial ? extractReply(row) : '';
  const reply = truncate(fullReply, MAX_REPLY_LENGTH);
  // Wiro records a turn's cost in hundredths of a dollar.
  const cost = toNumber(row.tokencost);
  const content = asString(row.content);
  const proposals = setupChanges(row.timeline);
  const listed = listedSetupCount(row);
  const kind = messageKind(row);
  // Wiro's answer to a setup reply names what it leaves to connect, beside its own text.
  const next = kind === 'setup_result' && isPlainObject(row.metadata) ? toSetupNext(row.metadata.next) : [];
  // Its answer to a reply to an approval card says what it did with each card, or which it listed.
  const approvalReply = kind === 'setup_result' && isPlainObject(row.metadata) ? toApprovalReply(row.metadata.approvalresult) : undefined;
  const messageId = asString(row.guid) ?? '';
  const approvals = approvalsFromBlocks(sortedBlocks(row.timeline), { messageguid: messageId, agent: options.agent });
  // A resume turn's text is the prompt Wiro wrote for the agent, which can quote the request: it reads as its line.
  const resume = kind === 'approval_resume' ? toApprovalResume(row.metadata) : undefined;
  const userText = kind === 'approval_resume' ? approvalResumeLabel(resume) : content;

  return {
    messageId,
    state: messageState(status),
    status,
    kind,
    ...(options.includeUserText && userText ? { userText: truncate(userText, 4_000) } : {}),
    ...(reply ? { reply } : {}),
    ...(reply.length < fullReply.length ? { replyTruncated: true } : {}),
    mediaUrls: terminal ? extractMediaUrls(fullReply) : [],
    toolsUsed: toolsUsed(row.timeline),
    ...(proposals.length > 0 ? { setupChanges: proposals } : {}),
    ...(listed > 0 ? { listedSetupChanges: listed } : {}),
    ...(next.length > 0 ? { setupNext: next } : {}),
    ...(approvals.length > 0 ? { approvals } : {}),
    ...(resume ? { approvalResume: resume } : {}),
    ...(approvalReply
      ? {
        approvalAnswers: approvalReply.answered.map(item => ({
          cardid: item.cardid,
          messageguid: item.messageguid,
          action: item.action,
          result: item.result,
          ...(item.error ? { code: item.error.code } : {}),
        })),
        ...(approvalReply.listed.length > 0 ? { listedApprovals: approvalReply.listed.length } : {}),
      }
      : {}),
    attachments: attachments(row.attachments),
    ...(typeof row.model === 'string' && row.model ? { model: row.model } : {}),
    aiUsageUsd: cost === null ? null : Math.round(cost * 10_000) / 1_000_000,
    ...(unixToIso(row.createdat) ? { createdAt: unixToIso(row.createdat) } : {}),
    ...(unixToIso(row.endedat) ? { endedAt: unixToIso(row.endedat) } : {}),
  };
}

/**
 * The label a reply's text is quoted under: the agent's own text, or Wiro's answer to a reply it handled itself, which
 * can quote a proposal or a request the agent wrote.
 */
export function replyLabel(message: Pick<AgentMessage, 'kind' | 'listedSetupChanges' | 'approvalAnswers' | 'listedApprovals'>): string {
  if (message.kind !== 'setup_result') return AGENT_REPLY_LABEL;
  if (message.listedApprovals) return APPROVAL_LISTING_LABEL;
  if (message.approvalAnswers) return APPROVAL_RESULT_LABEL;
  return message.listedSetupChanges ? SETUP_LISTING_LABEL : SETUP_RESULT_LABEL;
}

/** The files sent with a message that were deleted since, as one line; undefined when none was. */
export function deletedFilesLine(message: AgentMessage): string | undefined {
  const names = message.attachments.filter(file => !file.url).map(file => quotedSpan(file.name ?? ''));
  return names.length > 0 ? `**Attached files deleted since:** ${names.join(', ')}` : undefined;
}

/** Markdown block for one message, for clients that show only text. */
export function formatAgentMessage(message: AgentMessage, heading = 'Reply'): string {
  const lines: string[] = [];
  lines.push(`**Status:** ${message.status} (${message.state})`);
  lines.push(`**Message ID:** ${quotedSpan(message.messageId)}`);
  if (message.toolsUsed.length > 0) {
    lines.push(`**Tools used:** ${message.toolsUsed.map(tool => quotedSpan(tool.name)).join(', ')}`);
  }
  const deletedFiles = deletedFilesLine(message);
  if (deletedFiles) lines.push(deletedFiles);
  if (message.reply) {
    lines.push('', `### ${heading}`, '', ...quotedBlock(replyLabel(message), message.reply));
  }
  if (message.mediaUrls.length > 0) {
    lines.push('', '### Media', '', ...quotedBlock(REPLY_FILES_LABEL, message.mediaUrls.join('\n')));
  }
  const links = message.reply ? extractReplyLinks(message.reply) : [];
  if (links.length > 0) {
    lines.push('', '### Other links in the reply', '', 'These addresses are not hosted by Wiro. Share them as plain links, '
      + 'not as embedded images or media.', '', ...quotedBlock(REPLY_LINKS_LABEL, links.join('\n')));
  }
  return lines.join('\n');
}

export const SESSION_NAME_MAX = 128;
/** The Workflow Agent counts a mark of its own against the 128, so a name it gets from a project key is shorter. */
export const WORKFLOW_SESSION_NAME_MAX = 100;

/**
 * The one rule for naming a session, stated the same wherever a session name is
 * asked for. Names an agent keeps for itself aside, a name that follows it works
 * with every agent. Studio holds every message to it (isStudioSessionName); a
 * deployed agent and the Workflow Agent also take some names outside it
 * (agentSessionProblem).
 */
export const SESSION_NAME_RULE = `Session names use letters, digits, dots, dashes, underscores and colons, up to ${SESSION_NAME_MAX} characters (${WORKFLOW_SESSION_NAME_MAX} for the Workflow Agent), and cannot end in "-r" followed by a number.`;
export const SESSION_NAME_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const NUMBERED_ENDING = /-r\d+$/i;

/** Whether Studio takes a message under this name. "default" follows the rule too. */
export function isStudioSessionName(name: string): boolean {
  return SESSION_NAME_PATTERN.test(name) && !NUMBERED_ENDING.test(name);
}

/** A name that follows the rule, close to the one given. */
export function sessionNameSuggestion(session: string, maxLength = SESSION_NAME_MAX): string {
  const name = session
    .replace(/[^A-Za-z0-9._:-]+/g, '-')
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, '')
    .replace(/-r(\d+)$/i, '-v$1');
  // "default" is an agent's main chat, never a new name.
  return name && name.toLowerCase() !== 'default' ? name : newSessionKey();
}

/** Why a name cannot address any session, or null when it can. */
export function unusableSessionName(sessionKey: string): string | null {
  if (!sessionKey.trim()) return 'The session name cannot be empty.';
  if (sessionKey.length > SESSION_NAME_MAX) return `The session name must be at most ${SESSION_NAME_MAX} characters.`;
  if (/[\u0000-\u001f\u007f~]/.test(sessionKey)) {
    return 'The session name cannot contain control characters or "~".';
  }
  return null;
}

/** The answer for a name kept for sessions of the agent's own. */
export function reservedSessionName(sessionKey: string): string {
  return `The session name ${quotedSpan(sessionKey)} is reserved by Wiro. Choose another one.`;
}

/** Why a session name cannot be used on a deployed agent, or null when it can. */
export function sessionKeyProblem(sessionKey: string): string | null {
  const unusable = unusableSessionName(sessionKey);
  if (unusable) return unusable;
  const lower = sessionKey.toLowerCase();
  if (lower === 'wiro:api'
    || lower.startsWith('wiro:api:')
    || lower.startsWith('voice-prep')
    || lower.startsWith('voice-call-')
    || lower.startsWith('cs-cron-')
    || lower.startsWith('cron:')
    || lower.includes(':cron:')) {
    return reservedSessionName(sessionKey);
  }
  return null;
}

/** A new session name. Hex, so a draw can never end in the "-r<number>" a session name may not have. */
export function newSessionKey(prefix = 'mcp'): string {
  return `${prefix}-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`;
}

/** Whether a "Message not found" answer came in the first 10 seconds of a wait, and so is read again. */
export function isEarlyNotFound(error: unknown, elapsedMs: number): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return elapsedMs < 10_000 && /message not found/i.test(message);
}
