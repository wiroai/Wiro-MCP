import { WiroApiError, type WiroClient } from '../client.js';
import {
  ApiResultError,
  apiErrorMessage,
  asString,
  hasErrorCode,
  isPlainObject,
  MODEL_ACCESS_CODE,
  modelAccessNote,
  requireApiSuccess,
  SPEND_LIMIT_CODE,
  spendLimitNote,
  toNumber,
  type ApiEnvelope,
  type RefusalNoteOptions,
} from './api.js';
import {
  SESSION_NAME_RULE,
  WORKFLOW_SESSION_NAME_MAX,
  isStudioSessionName,
  newSessionKey,
  reservedSessionName,
  sessionKeyProblem,
  sessionNameSuggestion,
  unusableSessionName,
} from './agent-message.js';
import { quotedSpan } from './quoted-text.js';
import { fetchPublicFile } from './remote-file.js';
import { ADD_FUNDS_URL, centsToUsd, isWalletNotRead, pausedUsage, WALLET_NOT_READ_NOTE } from './user-agent.js';

// Studio, the Workflow Agent and the user's own deployed agents speak the same
// message protocol behind three route families. Everything that differs
// between them (paths, how a session is addressed, which errors mean what)
// lives here so the tools stay identical for all three.

export type AgentKind = 'studio' | 'workflow-agent' | 'deployed';

export interface AgentTarget {
  kind: AgentKind;
  /** The value to pass back as `agent` in later calls. */
  agent: string;
  agentGuid?: string;
  /** Sentence start: "Studio", "The Workflow Agent", "Your agent". */
  name: string;
  /** Mid-sentence: "Studio", "the Workflow Agent", "your agent". */
  label: string;
}

export type AgentOperation =
  | 'send'
  | 'sendForm'
  | 'detail'
  | 'history'
  | 'sessions'
  | 'cancel'
  | 'deleteSession'
  | 'status';

const ENDPOINTS: Record<AgentKind, Partial<Record<AgentOperation, string>>> = {
  studio: {
    send: '/Studio/Message/Send',
    sendForm: '/Studio/Message/SendForm',
    detail: '/Studio/Message/Detail',
    history: '/Studio/Message/History',
    sessions: '/Studio/Message/Sessions',
    cancel: '/Studio/Message/Cancel',
    // ClearSession deletes the session's messages and resets Studio's memory of it.
    deleteSession: '/Studio/Message/ClearSession',
    status: '/Studio/Status',
  },
  'workflow-agent': {
    send: '/StudioWorkflow/Message/Send',
    sendForm: '/StudioWorkflow/Message/SendForm',
    detail: '/StudioWorkflow/Message/Detail',
    history: '/StudioWorkflow/Message/History',
    sessions: '/StudioWorkflow/Message/Sessions',
    cancel: '/StudioWorkflow/Message/Cancel',
    deleteSession: '/StudioWorkflow/Message/DeleteSession',
    status: '/StudioWorkflow/Status',
  },
  deployed: {
    send: '/UserAgent/Message/Send',
    sendForm: '/UserAgent/Message/Send',
    detail: '/UserAgent/Message/Detail',
    history: '/UserAgent/Message/History',
    sessions: '/UserAgent/Message/Sessions',
    cancel: '/UserAgent/Message/Cancel',
    deleteSession: '/UserAgent/Message/DeleteSession',
  },
};

export const AGENT_INPUT_DESCRIPTION = 'Which agent: "studio" (Wiro Studio, the media agent that runs '
  + 'models for you), "workflow-agent" (the Workflow Agent, which designs Wiro workflows) or the '
  + 'guid of one of your deployed agents (from list_my_agents).';

export const WORKFLOW_AGENT_MAX_MESSAGE_BYTES = 16 * 1024;
const WORKFLOW_SESSION_PATTERN = /^[A-Za-z0-9._:-]+$/;
const AGENT_GUID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{2,127}$/;
const PRODUCT_UNAVAILABLE_PATTERN = /^agent (is|has no remaining|not found)|not configured/i;
export const BARE_UNAVAILABLE_PATTERN = /temporarily unavailable/i;
export const BACKGROUND_REPLY_PATTERN = /working on it in the background/i;
// Tools whose use in a turn marks a hand-off to the background, whatever the
// reply says.
const BACKGROUND_TOOLS = new Set(['sessions_spawn', 'sessions_yield']);

/** Whether a finished turn handed (part of) its work to the background, to be delivered later. */
export function isBackgroundHandOff(
  reply: string | undefined,
  tools: Array<{ name: string; status?: string }>,
): boolean {
  // A hand-off tool that failed handed nothing over.
  return BACKGROUND_REPLY_PATTERN.test(reply ?? '')
    || tools.some(tool => BACKGROUND_TOOLS.has(tool.name) && tool.status !== 'error');
}

export function resolveAgentTarget(input: string): AgentTarget {
  const value = input.trim();
  const lower = value.toLowerCase();
  if (lower === 'studio') {
    return { kind: 'studio', agent: 'studio', name: 'Studio', label: 'Studio' };
  }
  if (lower === 'workflow-agent' || lower === 'workflow_agent' || lower === 'workflowagent') {
    return { kind: 'workflow-agent', agent: 'workflow-agent', name: 'The Workflow Agent', label: 'the Workflow Agent' };
  }
  if (!AGENT_GUID_PATTERN.test(value)) {
    throw new Error('agent must be "studio", "workflow-agent" or the guid of one of your deployed agents. '
      + 'list_my_agents shows the guids.');
  }
  return { kind: 'deployed', agent: value, agentGuid: value, name: 'Your agent', label: 'your agent' };
}

export function agentEndpoint(target: AgentTarget, operation: AgentOperation): string {
  const path = ENDPOINTS[target.kind][operation];
  if (!path) throw new Error(`${target.name} does not support this action.`);
  return path;
}

/**
 * Why a session name cannot be used with this agent, or null. Each agent has its
 * own check. Studio holds every message it is sent to SESSION_NAME_RULE, and any
 * name can be read, cancelled and deleted under the name it has. The Workflow Agent
 * takes the same characters everywhere and a shorter name for a message. A deployed
 * agent takes any name but those of its own sessions. Studio itself refuses a new
 * name that differs from a stored one only in capitals: only it can see that, so
 * the answer comes from it.
 */
export function agentSessionProblem(
  target: AgentTarget,
  session: string,
  use: 'send' | 'read' = 'read',
): string | null {
  if (target.kind === 'deployed') return sessionKeyProblem(session);
  if (target.kind === 'studio') {
    if (use === 'read') return unusableSessionName(session);
    if (isStudioSessionName(session)) return null;
    return `Nothing was sent. ${SESSION_NAME_RULE} The pattern is ^[A-Za-z0-9._:-]{1,128}$. Use a name such as `
      + `"${sessionNameSuggestion(session)}". A session under another name can still be read with `
      + 'get_agent_conversation and deleted with delete_agent_session, but not sent to: to go on with it, start a new '
      + 'session and say in the first message where it left off.';
  }
  // A name over the shorter limit gets the rule, not the longer limit for reading.
  const overSendLimit = use === 'send' && session.length > WORKFLOW_SESSION_NAME_MAX;
  const problem = overSendLimit ? null : unusableSessionName(session);
  if (problem) return problem;
  if (session.toLowerCase().includes(':cron:')) return reservedSessionName(session);
  if (overSendLimit || !WORKFLOW_SESSION_PATTERN.test(session)) {
    return use === 'send'
      ? `Nothing was sent. ${SESSION_NAME_RULE} Use a name such as "${sessionNameSuggestion(session, WORKFLOW_SESSION_NAME_MAX)}".`
      : SESSION_NAME_RULE;
  }
  return null;
}

/**
 * Studio shares the user's wiro.ai chat history, so a message without a
 * session opens a new one instead of landing in their main Studio chat. The
 * Workflow Agent keeps an API key's sessions apart from the user's own chats
 * on wiro.ai; a new session keeps unrelated requests apart there too. A
 * deployed agent's "default" session is its owner's own chat.
 */
export function resolveSendSession(
  target: AgentTarget,
  session: string | undefined,
): { session: string; created: boolean } {
  if (session === undefined || session.trim() === '') {
    if (target.kind === 'deployed') return { session: 'default', created: false };
    return { session: newSessionKey('mcp'), created: true };
  }
  const problem = agentSessionProblem(target, session, 'send');
  if (problem) throw new Error(problem);
  return { session, created: false };
}

/** The session to address a stored message with. */
export function resolveReadSession(target: AgentTarget, session: string | undefined): string | undefined {
  if (session === undefined || session.trim() === '') {
    // Studio and the Workflow Agent read a missing session as "default" (for the
    // Workflow Agent, the API key's own main session); a deployed agent can
    // find the message by its id alone.
    return target.kind === 'deployed' ? undefined : 'default';
  }
  const problem = agentSessionProblem(target, session);
  if (problem) throw new Error(problem);
  return session;
}

export function agentRequestBody(
  target: AgentTarget,
  session: string | undefined,
  fields: Record<string, unknown> = {},
): Record<string, unknown> {
  const body: Record<string, unknown> = { ...fields };
  if (target.kind === 'deployed') body.useragentguid = target.agentGuid;
  if (session !== undefined) body.sessionkey = session;
  return body;
}

export const WORKFLOW_AGENT_KEY_REFUSED = 'The Workflow Agent did not accept this API key (HTTP 403: '
  + 'Bearer authentication is required). It is available on wiro.ai. From here you can still build '
  + 'and change workflows directly with create_workflow and update_workflow.';

/** Turns HTTP refusals that only mean "not available to this caller" into readable answers. */
export function mapAgentHttpError(target: AgentTarget, error: unknown): unknown {
  if (!(error instanceof WiroApiError) || error.status !== 403 || target.kind === 'deployed') {
    return error;
  }
  if (/must be a member of this team/i.test(error.responseBody)) {
    return new ApiResultError(
      `${target.kind === 'studio' ? 'Studio' : 'The Workflow Agent'} refused this API key (HTTP 403): the key belongs `
        + 'to a team project, and the person who created it is no longer a member of that team. Ask a team admin '
        + 'for a new key, or use a key from a project you can still access.',
      [403],
      {},
    );
  }
  if (target.kind !== 'workflow-agent') return error;
  if (/bearer authentication is required/i.test(error.responseBody)) {
    return new ApiResultError(WORKFLOW_AGENT_KEY_REFUSED, [403], {});
  }
  if (/workspace is not available/i.test(error.responseBody)) {
    return new ApiResultError(
      'The Workflow Agent refused the workspace of the connected project (HTTP 403). The connected project '
        + 'decides the workspace: connect with a project from the workspace you want to work in, by its API key '
        + 'or a browser sign-in.',
      [403],
      {},
    );
  }
  return error;
}

export async function callAgent<T extends ApiEnvelope = ApiEnvelope & Record<string, unknown>>(
  client: WiroClient,
  target: AgentTarget,
  operation: AgentOperation,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<T> {
  const path = agentEndpoint(target, operation);
  try {
    return await client.post<T>(path, body, signal);
  } catch (error) {
    throw mapAgentHttpError(target, error);
  }
}

export async function callAgentForm<T extends ApiEnvelope = ApiEnvelope & Record<string, unknown>>(
  client: WiroClient,
  target: AgentTarget,
  form: FormData,
  signal?: AbortSignal,
): Promise<T> {
  const path = agentEndpoint(target, 'sendForm');
  try {
    return await client.postForm<T>(path, form, signal);
  } catch (error) {
    throw mapAgentHttpError(target, error);
  }
}

/** One stored message row, or ApiResultError("Message not found"). */
export async function readAgentMessage(
  client: WiroClient,
  target: AgentTarget,
  messageId: string,
  session: string | undefined,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const body = agentRequestBody(target, session, { messageguid: messageId });
  const response = await callAgent(client, target, 'detail', body, signal);
  requireApiSuccess(response, 'Message not found');
  const data = (response as Record<string, unknown>).data;
  if (!isPlainObject(data)) {
    throw new ApiResultError('Message not found', [], response as Record<string, unknown>);
  }
  return data;
}

// ─── Send refusals ──────────────────────────────────────────────────

// These texts serve personal and team agents alike, so each one also names
// who can take its steps on a team agent.
const DEPLOYED_STATUS_HELP: Record<number, string> = {
  0: 'Your agent is stopped. Start it with control_agent (action "start"), wait until get_my_agent '
    + 'shows it running, then send the message again. On a team agent, starting it needs a team admin or the '
    + 'person who deployed it.',
  1: 'Your agent is stopping. Wait a moment, check get_my_agent, and start it again with control_agent '
    + 'if you still need it.',
  2: 'Your agent is queued to start, which can take a while. Wait until get_my_agent shows it running, then send the message again.',
  3: 'Your agent is starting. Wait 30 to 60 seconds and send the message again; get_my_agent shows when it is running.',
  5: 'Your agent is in an error state. Restart it with control_agent (action "restart"); '
    + 'get_agent_activity (logs) can show what went wrong. On a team agent, both need a team admin or the '
    + 'person who deployed it.',
  // Status 6 waits on the agent's required settings (its credentials) and its plan, never on a connector.
  6: 'Your agent\'s setup is incomplete. get_my_agent lists the required settings that are missing; save them with '
    + 'set_agent_credentials or, for a Wiro project, bind_agent_project, then start the agent. Connectors do not hold the '
    + 'start. If get_my_agent shows no active plan, pay for one with manage_agent_billing (action subscribe), which '
    + 'returns the price first. On a team agent, a team admin or the person who deployed it saves credentials and pays '
    + 'for the plan.',
};

// Status 1 is also an agent that stops only to start again, to load a change (a setup change, a key, a skill).
// Wiro then says it is restarting, and it needs no start.
const RESTARTING_HELP = 'Your agent is restarting and starts again by itself, in a minute or two. '
  + 'Wait until get_my_agent shows it running, then send the message again.';
const RESTARTING_PATTERN = /\brestarting\b/i;

export interface SelectableModels {
  models: string[];
  defaultModel?: string;
  /** A Model Access rule blocks the default chat model, so a message that names no model is refused with code 92. */
  defaultBlocked?: boolean;
}

/**
 * Chat models a caller may pick for Studio or the Workflow Agent. Status marks a model the caller's Model Access
 * rules block as not selectable, so it is left out. The default is the agent's own chat model, the one a message
 * that names no model chats with.
 */
export async function readSelectableModels(
  client: WiroClient,
  target: AgentTarget,
  signal?: AbortSignal,
): Promise<SelectableModels | null> {
  if (target.kind === 'deployed') return null;
  try {
    const status = requireApiSuccess(await callAgent(client, target, 'status', {}, signal), '') as Record<string, unknown>;
    const rates = status.tokenRates;
    if (!isPlainObject(rates) || !isPlainObject(rates.models)) return null;
    const models = Object.entries(rates.models)
      .filter(([, meta]) => isPlainObject(meta) && meta.selectable === true)
      .map(([key]) => key);
    const agentModel = status.agentModel;
    const chatModel = isPlainObject(agentModel) ? asString(agentModel.chatModel)?.trim() : undefined;
    const defaultModel = chatModel || asString(rates.default_model);
    return {
      models,
      ...(defaultModel ? { defaultModel } : {}),
      ...(status.agentModelBlocked === true ? { defaultBlocked: true } : {}),
    };
  } catch {
    return null;
  }
}

/** After a Model Access refusal of a message to Studio or the Workflow Agent: the chat models the rules leave open. */
function openChatModelsText(target: AgentTarget, open: SelectableModels): string {
  if (open.models.length === 0) {
    return `The rules leave ${target.label} no chat model to use, so it cannot take a message until a rule allows one.`;
  }
  const fallback = !open.defaultModel
    ? ''
    : open.defaultBlocked
      ? ` The default chat model, ${open.defaultModel}, is blocked, so leaving model out does not help.`
      : ` Leaving model out uses the default, ${open.defaultModel}.`;
  return `Chat models the rules allow for ${target.label}: ${open.models.join(', ')}. Send again with the one the user `
    + `picks as model, only once they pick it.${fallback}`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

// What follows Wiro's refusal of a message to a deployed agent with no active plan: it does not run, so funds do not
// help it.
const NO_PLAN_NOTE = 'The message was not sent, and nothing was charged. The agent runs only with an active plan, so '
  + 'adding funds does not run it. get_my_agent shows its plan: manage_agent_billing with action renew brings back an '
  + 'expired plan, and action subscribe starts a new one; both quote the price first and charge nothing without '
  + 'confirm: true. Once the plan is active, send the message again.';

/**
 * What follows Wiro's refusal of a message to a deployed agent that has no AI usage it can pay for: nothing was sent
 * or charged, and the balance takes funds on wiro.ai. wallet: the balance that pays, when Wiro names it.
 */
function noUsageLeftNote(wallet: 'personal' | 'team' | undefined): string {
  const team = wallet === 'team' ? ' (select the agent\'s team in the dashboard first)' : wallet ? '' : ' (for a team agent, select its team in the dashboard first)';
  return `The message was not sent, and nothing was charged. Funds are added at ${ADD_FUNDS_URL}${team}; then send `
    + 'the message again. A larger plan includes more AI usage each month: manage_agent_billing with action change_plan '
    + 'quotes a move. get_my_agent shows the agent\'s AI usage and the balance.';
}

/** Where to look before sending a message again whose fate is unknown. */
function checkBeforeResending(target: AgentTarget, session: string): string {
  return `Check get_agent_conversation with agent "${target.agent}" and session ${quotedSpan(session)} before sending it again.`;
}

/** A readable explanation for a Send that Wiro refused. */
export async function explainSendRefusal(
  client: WiroClient,
  target: AgentTarget,
  response: Record<string, unknown>,
  session: string,
  signal?: AbortSignal,
  notes: RefusalNoteOptions = {},
): Promise<string> {
  const error = new ApiResultError(
    apiErrorMessage(response as ApiEnvelope, 'The message was not accepted.'),
    ((response.errors as Array<{ code?: number | string }> | undefined) ?? [])
      .map(item => item?.code)
      .filter((code): code is number | string => code !== undefined && code !== null),
    response,
  );
  const message = error.message;

  // A bare "temporarily unavailable" answer leaves open whether the turn was
  // queued, so the text says to check before sending again.
  if (BARE_UNAVAILABLE_PATTERN.test(message)
    && response.agentstatus === undefined && response.agentbalance === undefined && response.agentusage === undefined) {
    return `${target.name} is temporarily unavailable. The message may still have been queued. `
      + checkBeforeResending(target, session);
  }

  if (isWalletNotRead(error)) return `${message}\n\n${WALLET_NOT_READ_NOTE}`;

  // The workspace's spend limit (Studio, the Workflow Agent) or the agent's own.
  if (hasErrorCode(error, SPEND_LIMIT_CODE)) return `${message}\n\n${spendLimitNote(message, notes)}`;

  // A Model Access rule blocks the model the message asked for. For Studio and the Workflow Agent that is the
  // turn's chat model, the default one when the message names none.
  if (hasErrorCode(error, MODEL_ACCESS_CODE)) {
    const note = `${message}\n\n${modelAccessNote(notes)}`;
    if (target.kind === 'deployed') return note;
    const open = await readSelectableModels(client, target, signal);
    return open ? `${note}\n\n${openChatModelsText(target, open)}` : note;
  }

  if (target.kind !== 'deployed' && hasErrorCode(error, 97)) {
    const walletUsd = toNumber(response.walletUsd);
    const minimum = toNumber(response.minTopup) ?? 10;
    return `${target.name} needs at least ${formatUsd(minimum)} in the Wiro wallet of the connected project's `
      + `workspace to start a turn${walletUsd === null ? '' : `; the wallet has ${formatUsd(walletUsd)}`}. `
      + `Funds are added at https://wiro.ai/panel/wallet/deposit/credit-card (for a team project, select that team in the dashboard first); then send the message again. The ${formatUsd(minimum)} is a minimum to start, `
      + 'not a spending cap. get_account shows the current balance.';
  }

  if (target.kind !== 'deployed'
    && (response.agentstatus !== undefined || response.agentbalance !== undefined
      || PRODUCT_UNAVAILABLE_PATTERN.test(message))) {
    return `${target.name} is temporarily unavailable. Please try again shortly.`;
  }

  if (/invalid model|selectable model allowlist/i.test(message)) {
    const lines = [message];
    const selectable = await readSelectableModels(client, target, signal);
    if (selectable && selectable.models.length > 0) {
      lines.push(`Models you can choose: ${selectable.models.join(', ')}`
        + (selectable.defaultModel && !selectable.defaultBlocked ? ` (default: ${selectable.defaultModel}).` : '.'));
    }
    lines.push(selectable?.defaultBlocked
      ? 'Send again with one of these. A Model Access rule blocks the default chat model, so leaving model out does not help.'
      : 'Send again with one of these, or leave model out to use the default.');
    return lines.join('\n');
  }

  if (target.kind === 'deployed') {
    // The agent used the AI usage its plan includes and the balance is short: Wiro says so with code 97 and the
    // agent's usage (agentusage), and its sentence names the amounts. An agent with no active plan gets the same
    // code with pausedreason "plan": it runs only with a plan, whatever the balance holds.
    const paused = pausedUsage(response);
    if (paused?.pausedReason === 'plan') return `${message}\n\n${NO_PLAN_NOTE}`;
    if (paused) return `${message}\n\n${noUsageLeftNote(paused.wallet)}`;
    // An older Wiro answers with the agent's credits, which count hundredths of a dollar.
    const balance = response.agentbalance;
    if (isPlainObject(balance)) {
      const monthly = toNumber(balance.monthlycredits);
      const used = toNumber(balance.usedcredits);
      return 'Your agent has no AI usage left this period'
        + (monthly !== null && used !== null
          ? ` (${formatUsd(centsToUsd(Math.min(used, monthly)))} of ${formatUsd(centsToUsd(monthly))} included used)`
          : '')
        + '. It takes new messages again when its plan renews; a larger plan includes more AI usage each month '
        + '(manage_agent_billing with action change_plan quotes a move). On a team agent, paying needs a team admin, '
        + 'the organization\'s owner or the person who deployed it.';
    }
    const status = toNumber(response.agentstatus);
    if (status === 1 && RESTARTING_PATTERN.test(message)) return RESTARTING_HELP;
    if (status !== null) {
      return DEPLOYED_STATUS_HELP[status] ?? `${message} Check the agent with get_my_agent.`;
    }
    if (/belongs to a team|personal workspace|different team/i.test(message)) {
      return `${message} The connected project decides the workspace: connect with a project from the agent's workspace, by its API key or a browser sign-in.`;
    }
  }

  if (/reserved sessionkey/i.test(message)) {
    return 'That session name is reserved by Wiro. Choose another session name.';
  }
  if (/too many files/i.test(message)) {
    return `${message}. Send at most 8 attachments per message.`;
  }
  if (/file format invalid/i.test(message)) {
    return `${message}. Attach a supported image, video, audio or document file.`;
  }
  return message;
}

/** Wording for a Send that failed before Wiro answered. Never retried. */
export function sendTransportError(target: AgentTarget, error: unknown, session: string): Error {
  if (error instanceof ApiResultError) return error;
  if (error instanceof WiroApiError && error.status === 413) {
    return new Error('An attachment is too large for Wiro (HTTP 413). Each file must be at most '
      + `${target.kind === 'workflow-agent' ? '50' : '100'} MB.`);
  }
  if (error instanceof WiroApiError && error.status >= 400 && error.status < 500) {
    return error;
  }
  const reason = error instanceof Error ? error.message : String(error);
  return new Error(`The send request did not complete (${reason}). The message may still have been queued. `
    + checkBeforeResending(target, session));
}

/** Wording for a Send that Wiro accepted without saying which message it queued. */
export function sendWithoutIdError(target: AgentTarget, session: string): Error {
  return new Error('Wiro accepted the message but returned no message id. ' + checkBeforeResending(target, session));
}

// ─── Attachments ────────────────────────────────────────────────────

export const MAX_ATTACHMENTS = 8;
const ATTACHMENT_TOTAL_BYTES = 200 * 1024 * 1024;

export interface AttachmentFile {
  name: string;
  contentType: string;
  data: Uint8Array;
}

const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/heic': 'heic',
  'image/svg+xml': 'svg',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/quicktime': 'mov',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/mp4': 'm4a',
  'audio/x-m4a': 'm4a',
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'text/markdown': 'md',
};

const TYPE_BY_EXTENSION: Record<string, string> = Object.fromEntries(
  Object.entries(EXTENSION_BY_TYPE).map(([type, extension]) => [extension, type]),
);

/** A file name with the right extension, which Wiro uses to accept or refuse the upload. */
export function attachmentFileName(url: string, contentType: string | undefined, index: number): string {
  let base = '';
  try {
    const segment = new URL(url).pathname.split('/').filter(Boolean).pop() ?? '';
    base = decodeURIComponent(segment);
  } catch {
    base = '';
  }
  base = base.replace(/[^A-Za-z0-9._ -]/g, '_').replace(/^[.\s]+/, '').slice(0, 120);
  const type = (contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const hasExtension = /\.[A-Za-z0-9]{2,5}$/.test(base);
  if (base && hasExtension) return base;
  const extension = EXTENSION_BY_TYPE[type];
  const stem = base || `attachment-${index + 1}`;
  return extension ? `${stem}.${extension}` : stem;
}

function attachmentContentType(name: string, header: string | undefined): string {
  const type = (header ?? '').split(';')[0]?.trim().toLowerCase();
  if (type && type !== 'application/octet-stream') return type;
  const extension = name.split('.').pop()?.toLowerCase() ?? '';
  return TYPE_BY_EXTENSION[extension] ?? 'application/octet-stream';
}

/** Downloads every URL before anything is sent, so a bad URL never leaves half a turn behind. */
export async function downloadAttachments(
  target: AgentTarget,
  urls: string[],
  refusedAddresses?: readonly string[],
): Promise<AttachmentFile[]> {
  if (urls.length > MAX_ATTACHMENTS) {
    throw new Error(`Send at most ${MAX_ATTACHMENTS} attachments per message.`);
  }
  const maxBytes = (target.kind === 'workflow-agent' ? 50 : 100) * 1024 * 1024;
  const files: AttachmentFile[] = [];
  let total = 0;
  for (const [index, url] of urls.entries()) {
    const remote = await fetchPublicFile(url, { maxBytes, refusedAddresses });
    total += remote.data.length;
    if (total > ATTACHMENT_TOTAL_BYTES) {
      throw new Error('The attachments add up to more than 200 MB. Send fewer or smaller files.');
    }
    const name = attachmentFileName(url, remote.contentType, index);
    files.push({ name, contentType: attachmentContentType(name, remote.contentType), data: remote.data });
  }
  return files;
}

export function buildMessageForm(fields: Record<string, string>, files: AttachmentFile[]): FormData {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  for (const file of files) {
    form.append('attachments', new Blob([file.data], { type: file.contentType }), file.name);
  }
  return form;
}
