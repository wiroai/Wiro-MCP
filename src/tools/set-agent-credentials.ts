import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { WiroClient } from '../client.js';
import {
  asString,
  errorResult,
  errorText,
  isAgentNotFound,
  isPlainObject,
  readableApiMessage,
  toInteger,
  type ApiEnvelope,
} from '../utils/api.js';
import {
  afterWriteNotes,
  agentStatusLabel,
  agentStatusOf,
  channelStatuses,
  credentialFieldShape,
  credentialStatus,
  customSkillEntries,
  isWritableField,
  loadCredentialMeta,
  MAX_CREDENTIAL_ORDINAL,
  pausedSkillTitles,
  prepareCredentialWrite,
  readUserAgent,
  redactSecrets,
  UNKNOWN_CREDENTIAL_HINT,
  uploadFileName,
  WIRO_PROJECT_NOTE,
  type CredentialField,
  type CredentialMeta,
} from '../utils/agent-config.js';
import { readConnector } from '../utils/agent-connectors.js';
import { fetchPublicFile, type RemoteFile } from '../utils/remote-file.js';
import { bindProjectStep, skillOffTasksNote, toAgentDetail, WIRO_PROJECT_CREDENTIAL } from '../utils/user-agent.js';
import { isPlainTeamMember } from '../utils/workspace.js';
import { nextActionSchema, strictInput } from './schemas.js';

const credentialValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string(), z.number(), z.record(z.string(), z.unknown())])),
]);

const credentialStatusSchema = z.object({
  key: z.string(),
  title: z.string(),
  connected: z.boolean(),
  filled: z.boolean(),
  requiredMissing: z.boolean(),
  optional: z.boolean(),
  missingFields: z.array(z.string()),
});

const channelStatusSchema = z.object({
  id: z.string(),
  title: z.string(),
  credential: z.string(),
  enabled: z.boolean(),
  missingFields: z.array(z.string()),
});

const itemFieldSchema = z.object({
  field: z.string(),
  label: z.string(),
  type: z.string(),
  required: z.boolean(),
  pattern: z.string().optional(),
  options: z.array(z.string()).optional(),
  help: z.string().optional(),
});

const fieldDescriptionSchema = z.object({
  field: z.string(),
  label: z.string(),
  type: z.string(),
  valueFormat: z.string(),
  required: z.boolean(),
  writable: z.boolean(),
  secret: z.boolean(),
  pattern: z.string().optional(),
  options: z.array(z.string()).optional(),
  // A list of objects lists its entries' keys, and the keys of a list inside an entry.
  itemFields: z.array(itemFieldSchema.extend({ itemFields: z.array(itemFieldSchema).optional() })).optional(),
  fileTypes: z.array(z.string()).optional(),
  maxSizeKb: z.number().optional(),
  help: z.string().optional(),
  placeholder: z.string().optional(),
});

const outputSchema = {
  agentGuid: z.string(),
  mode: z.enum(['describe', 'write']),
  credential: z.object({
    key: z.string(),
    title: z.string(),
    kind: z.enum(['fields', 'channel']),
    fields: z.array(fieldDescriptionSchema),
    channel: z.object({ id: z.string(), requiredFields: z.array(z.string()) }).optional(),
    status: credentialStatusSchema.nullable(),
  }).optional(),
  applied: z.number().int().nonnegative().optional(),
  uploadedFiles: z.array(z.object({
    credential: z.string(),
    field: z.string(),
    url: z.string(),
  })).optional(),
  errors: z.array(z.string()).optional(),
  credentials: z.array(credentialStatusSchema).optional(),
  channels: z.array(channelStatusSchema).optional(),
  agentStatus: z.string().optional(),
  notes: z.array(z.string()),
  nextAction: nextActionSchema.optional(),
};

type CredentialUpsertBody = ApiEnvelope & {
  applied?: unknown;
  twilioWebhooksUpdated?: unknown;
  twilioWebhooksFailed?: unknown;
  twilioWebhookSkipped?: unknown;
  twilioWebhookError?: unknown;
};

type FileUploadBody = ApiEnvelope & { url?: unknown };

function valueFormat(field: CredentialField): string {
  switch (credentialFieldShape(field)) {
    case 'string-array':
      return 'list of text values';
    case 'object-array':
      return field.itemSchema.length > 0
        ? `list of objects with keys ${field.itemSchema.map(item => item.key).join(', ')}`
        : 'list of objects';
    case 'file':
      return 'public http(s) URL of the file; it is uploaded';
    case 'boolean':
      return 'true or false';
    case 'number':
      return 'number';
    case 'select':
      return field.options ? `one of: ${field.options.map(option => option || '(empty)').join(', ')}` : 'one option';
    default:
      if (field.encrypted || field.type === 'password') return 'secret text';
      if (field.type === 'email') return 'email address';
      if (field.type === 'url') return 'URL';
      return 'text';
  }
}

// Entry keys are shown two levels deep: a list's entries, and a list inside an entry.
const ENTRY_KEY_DEPTH = 2;

function describeItem(item: CredentialField) {
  return {
    field: item.key,
    label: item.label,
    type: item.type,
    required: item.required,
    ...(item.pattern ? { pattern: item.pattern } : {}),
    ...(item.options ? { options: item.options } : {}),
    ...(item.help ? { help: item.help } : {}),
  };
}

function describeField(field: CredentialField) {
  return {
    field: field.key,
    label: field.label,
    type: field.type,
    valueFormat: valueFormat(field),
    required: field.required,
    writable: isWritableField(field),
    secret: field.encrypted || field.type === 'password',
    ...(field.pattern ? { pattern: field.pattern } : {}),
    ...(field.options ? { options: field.options } : {}),
    ...(field.itemSchema.length > 0
      ? {
        itemFields: field.itemSchema.map(item => ({
          ...describeItem(item),
          ...(item.itemSchema.length > 0 ? { itemFields: item.itemSchema.map(describeItem) } : {}),
        })),
      }
      : {}),
    ...(field.fileTypes ? { fileTypes: field.fileTypes } : {}),
    ...(field.maxSizeKb !== undefined ? { maxSizeKb: field.maxSizeKb } : {}),
    ...(field.help ? { help: field.help } : {}),
    ...(field.placeholder ? { placeholder: field.placeholder } : {}),
  };
}

function credentialKind(meta: CredentialMeta): 'fields' | 'channel' {
  return meta.channel ? 'channel' : 'fields';
}

/** A field's line in the Fields list; a list of objects the user fills is followed by the keys of its entries. */
function fieldLines(field: CredentialField, depth = 0): string[] {
  const entries = credentialFieldShape(field) === 'object-array' && depth < ENTRY_KEY_DEPTH && isWritableField(field)
    ? field.itemSchema
    : [];
  const flags = [
    entries.length > 0 ? 'list of objects' : valueFormat(field),
    field.required ? 'required' : 'optional',
    !isWritableField(field) ? 'managed by Wiro' : null,
    field.pattern ? `pattern ${field.pattern}` : null,
  ].filter(Boolean).join(', ');
  const help = field.help ? `: ${field.help}` : '';
  const lead = entries.length > 0 ? `${help ? ' ' : '. '}Each entry:` : '';
  return [
    `${'  '.repeat(depth)}- \`${field.key}\` ${field.label} (${flags})${help}${lead}`,
    ...entries.flatMap(entry => fieldLines(entry, depth + 1)),
  ];
}

function errorMessages(body: ApiEnvelope): string[] {
  return (body.errors ?? [])
    .map(error => (typeof error?.message === 'string' ? readableApiMessage(error.message.trim()) : ''))
    .filter(Boolean);
}

/** The error for a key that is not a credential: a connector named by it is connected with connect_agent_connector. */
async function notACredential(client: WiroClient, key: string, signal: AbortSignal): Promise<Error> {
  const connector = await readConnector(client, key, signal).catch(() => null);
  return new Error(connector
    ? `${connector.title} is a Connector, not a credential: connect it with connect_agent_connector (list_agent_connectors with name "${key}" shows what it needs). Nothing was saved.`
    : `Unknown credential "${key}". ${UNKNOWN_CREDENTIAL_HINT}`);
}

export function registerSetAgentCredentials(server: McpServer, client: WiroClient): void {
  server.registerTool(
    'set_agent_credentials',
    {
      title: 'Set agent credentials',
      description: 'Save the credential fields of a deployed agent: its chat channels (Telegram, Slack, Discord: '
        + 'bot tokens and the IDs allowed to message it), Twilio Voice, settings such as a support email or a website, '
        + 'and the Wiro project key. Outside services are Connectors and connect with connect_agent_connector instead. '
        + 'Call with only credential (no fields) to see that credential\'s field keys, formats, which are required and '
        + 'what is already set on this agent; nothing is written then. Skip that call when list_agent_skills with name '
        + 'already showed the fields. Then call with fields. Every field is checked before anything is written; unknown '
        + 'or Wiro-managed fields are refused. File fields, such as Twilio Voice\'s hold audio, take a public URL and the '
        + 'file is uploaded. Values are never echoed back. A running agent restarts to load values that change, and one '
        + 'still stopping or queued for a restart, such as after a setup change approved in its chat, loads them with that '
        + 'restart; a save that changes nothing leaves it running. A channel key the agent asks for in its chat is '
        + 'saved here, never sent in a message; a setup proposal never names a channel. Channels turn on by themselves '
        + 'once all their required fields are set, and turn off when one is cleared. Saving a credential turns on the '
        + 'scheduled tasks that need it, and the result names any that stay paused until a skill they need is on; turn '
        + 'off any you do not want. To set the Wiro project the agent\'s video and voice skills run models with '
        + '(credential "wiro"), use bind_agent_project first: it takes no key. Only save a Wiro project API key here that '
        + 'the user gave you for this: model runs are billed to the wallet of the workspace that owns the project. The '
        + 'agent\'s model tools (wiro__*) come from the wiro connector (connect_agent_connector), which runs with this '
        + 'same project. On a team '
        + 'agent this needs a team admin or the person who deployed it; other team members can read the agent with '
        + 'get_my_agent and message it, so do not ask them for values they cannot save. The agents '
        + 'playbook (get_playbook) has the full setup walkthrough.',
      inputSchema: strictInput({
        agent_guid: z.string().min(1).describe('The deployed agent\'s guid, from list_my_agents.'),
        credential: z.string().optional()
          .describe('Describe mode: a credential key such as "telegram" or "twilio-voice". Used when fields is empty.'),
        fields: z.array(z.object({
          credential: z.string().min(1).describe('Credential key, for example "telegram", "slack" or "twilio-voice".'),
          field: z.string().min(1).describe('Field key inside that credential, for example "bottoken".'),
          value: credentialValueSchema.describe('The value. Lists are JSON arrays; a list of objects replaces the whole list. A file takes a public http(s) URL. An empty value clears an optional field. A required field cannot be cleared, except on a chat channel, which then turns off.'),
          parent_field: z.string().optional().describe('Only to change one entry of a list field: that list field\'s key, for example "groups".'),
          ordinal: z.number().int().min(0).max(MAX_CREDENTIAL_ORDINAL).optional()
            .describe(`With parent_field, and required with it: the entry's position in the list, from 0 to ${MAX_CREDENTIAL_ORDINAL}. A list holds at most ${MAX_CREDENTIAL_ORDINAL + 1} entries.`),
        })).max(100).optional()
          .describe('Fields to save. Send the fields of one credential together.'),
      }),
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ agent_guid, credential, fields }, extra) => {
      const secrets: string[] = [];
      try {
        if (!fields || fields.length === 0) {
          if (!credential?.trim()) {
            return errorResult(new Error('Pass fields to save, or credential to see what that credential needs.'));
          }
          return await describeCredential(client, agent_guid, credential.trim(), extra.signal);
        }

        const keys = [...new Set(fields.map(field => field.credential.trim()))];
        const metas = new Map<string, CredentialMeta | null>();
        for (const key of keys) metas.set(key, await loadCredentialMeta(client, key, extra.signal));
        // A key that is no credential may name a connector, which connects with the connector tools.
        const connectors = new Map<string, string>();
        for (const key of keys.filter(candidate => metas.get(candidate) === null)) {
          const connector = await readConnector(client, key, extra.signal).catch(() => null);
          if (connector) connectors.set(key, connector.title);
        }
        const prepared = prepareCredentialWrite(fields, metas, connectors);
        secrets.push(...prepared.secrets);
        if (prepared.errors.length > 0) {
          return errorResult(new Error(redactSecrets(`Nothing was saved:\n\n- ${prepared.errors.join('\n- ')}`, secrets)));
        }

        // Files are fetched before anything is written, so a bad URL leaves the agent untouched.
        const downloads: Array<{ file: typeof prepared.files[number]; remote: RemoteFile; contentType: string }> = [];
        for (const file of prepared.files) {
          const remote = await fetchPublicFile(file.url, {
            maxBytes: file.maxBytes,
            refusedAddresses: client.refusedAddresses,
          });
          const contentType = (remote.contentType ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
          if (file.fileTypes.length > 0 && !file.fileTypes.includes(contentType)) {
            return errorResult(new Error(`Nothing was saved: ${file.label} must be one of ${file.fileTypes.join(', ')}, but the file at ${file.url} is ${contentType || 'of an unknown type'}.`));
          }
          downloads.push({ file, remote, contentType });
        }

        const errors: string[] = [];
        const notes: string[] = [];
        let applied = 0;
        if (prepared.apiFields.length > 0) {
          const body = await client.post<CredentialUpsertBody>('/UserAgent/CredentialUpsert', {
            useragentguid: agent_guid,
            fields: prepared.apiFields,
          }, extra.signal);
          applied = toInteger(body.applied);
          if (body.result !== true) {
            const messages = errorMessages(body);
            errors.push(...(messages.length > 0 ? messages : ['The credentials were not saved.']));
            if (applied === 0) {
              return errorResult(new Error(redactSecrets(`Nothing was saved:\n\n- ${errors.join('\n- ')}`, secrets)));
            }
          }
          const updated = Array.isArray(body.twilioWebhooksUpdated) ? body.twilioWebhooksUpdated.length : 0;
          const failed = Array.isArray(body.twilioWebhooksFailed) ? body.twilioWebhooksFailed.filter(isPlainObject) : [];
          if (updated > 0) notes.push(`Calls to ${updated} Twilio number${updated === 1 ? '' : 's'} now reach the agent.`);
          if (failed.length > 0) {
            notes.push(`Twilio could not be updated for ${failed.length} number${failed.length === 1 ? '' : 's'}: ${asString(failed[0]?.error) ?? 'unknown error'}. Save the Twilio fields again to retry.`);
          }
          if (asString(body.twilioWebhookSkipped)) notes.push(`Twilio call routing was not updated: ${asString(body.twilioWebhookSkipped)}.`);
          if (asString(body.twilioWebhookError)) notes.push(`Twilio call routing failed: ${asString(body.twilioWebhookError)}.`);
        }

        const uploadedFiles: Array<{ credential: string; field: string; url: string }> = [];
        if (errors.length === 0) {
          for (const { file, remote, contentType } of downloads) {
            const form = new FormData();
            form.append('useragentguid', agent_guid);
            form.append('credentialkey', file.credential);
            form.append('fieldname', file.field);
            form.append(
              'file',
              new Blob([remote.data], contentType ? { type: contentType } : {}),
              uploadFileName(file.url, file.field, contentType),
            );
            const body = await client.postForm<FileUploadBody>('/UserAgent/CredentialFileUpload', form, extra.signal);
            if (body.result === true && asString(body.url)) {
              uploadedFiles.push({ credential: file.credential, field: file.field, url: asString(body.url) as string });
              applied += 1;
            } else {
              errors.push(`${file.label}: ${errorMessages(body).join(', ') || 'the upload failed'}.`);
            }
          }
        } else if (downloads.length > 0) {
          notes.push('Files were not uploaded because the other fields failed.');
        }

        let row: Record<string, unknown> | null = null;
        try {
          row = await readUserAgent(client, agent_guid, extra.signal);
        } catch {
          notes.push('The agent could not be read afterwards; check it with get_my_agent.');
        }
        const status = row ? agentStatusOf(row) : null;
        const statuses = row
          ? keys.map(key => credentialStatus(row as Record<string, unknown>, key, metas.get(key))).filter(entry => entry !== null)
          : [];
        const channels = row ? channelStatuses(row) : [];
        for (const channel of channels.filter(entry => keys.includes(entry.credential))) {
          notes.push(channel.enabled
            ? `${channel.title} is on.`
            : `${channel.title} turns on once these are set: ${channel.missingFields.join(', ') || 'its required fields'}.`);
        }
        const tasks = row
          ? customSkillEntries(row).filter(entry => entry.kind === 'scheduled_task' && entry.requiresCredentials.some(key => keys.includes(key)))
          : [];
        if (tasks.length > 0) {
          const titles = await pausedSkillTitles(client, tasks, extra.signal);
          notes.push(`Saving these credentials turns on the scheduled tasks that need them; turn off any you do not want.${skillOffTasksNote(tasks, titles)}`);
        }
        if (keys.includes(WIRO_PROJECT_CREDENTIAL)) {
          notes.push('Model runs started by this agent are billed to the wallet of the workspace that owns that project key.');
        }
        // The credentials the setup still waits for, named as get_my_agent names them.
        const setup = row ? toAgentDetail(row) : null;
        const stillMissing = setup?.setupRequired ? setup.missingCredentials : [];
        notes.unshift(...afterWriteNotes(status, stillMissing));

        const lines = [
          errors.length > 0 ? '## Credentials partly saved' : '## Credentials saved',
          '',
          `**Agent:** \`${agent_guid}\`${status !== null ? ` (${agentStatusLabel(status)})` : ''}`,
          `**Fields saved:** ${applied}`,
          ...uploadedFiles.map(file => `**Uploaded:** ${file.credential}.${file.field}: ${file.url}`),
          ...statuses.map(entry => `**${entry.title}:** ${entry.connected ? 'connected' : entry.filled ? 'set' : 'not complete'}${entry.missingFields.length > 0 ? `; missing ${entry.missingFields.join(', ')}` : ''}`),
          ...(errors.length > 0 ? ['', '### Problems', '', ...errors.map(error => `- ${error}`)] : []),
          '',
          ...notes.map(note => `- ${note}`),
        ];
        return {
          content: [{ type: 'text' as const, text: redactSecrets(lines.join('\n'), secrets) }],
          structuredContent: {
            agentGuid: agent_guid,
            mode: 'write' as const,
            applied,
            uploadedFiles,
            errors: errors.map(error => redactSecrets(error, secrets)),
            credentials: statuses,
            channels,
            ...(status !== null ? { agentStatus: agentStatusLabel(status) } : {}),
            notes: notes.map(note => redactSecrets(note, secrets)),
          },
          ...(errors.length > 0 ? { isError: true } : {}),
        };
      } catch (error) {
        return errorResult(new Error(redactSecrets(errorText(error), secrets)));
      }
    },
  );
}

async function describeCredential(
  client: WiroClient,
  agentGuid: string,
  key: string,
  signal: AbortSignal,
) {
  const meta = await loadCredentialMeta(client, key, signal);
  if (!meta) return errorResult(await notACredential(client, key, signal));
  const notes: string[] = [];
  let row: Record<string, unknown> | null = null;
  try {
    row = await readUserAgent(client, agentGuid, signal);
  } catch (error) {
    // Only a read that failed for another reason still shows what the credential needs.
    if (isAgentNotFound(error)) return errorResult(error);
    notes.push(`The agent could not be read: ${errorText(error)}`);
  }
  const status = row ? credentialStatus(row, key, meta) : null;
  const kind = credentialKind(meta);
  const fields = meta.fields.map(describeField);

  if (row && await isPlainTeamMember(client, row, signal)) {
    notes.push('This connection acts as a member of this agent\'s team without admin rights, so it can save credentials '
      + 'here only if the person who created the connected project deployed the agent. Before asking for any value, ask '
      + 'the user whether they created this project and deployed the agent. If not, a team admin or the person who '
      + 'deployed it saves them in the Wiro dashboard.');
  }
  if (meta.platformOnly) notes.push(`${meta.title} is managed by Wiro; there is nothing to set.`);
  if (meta.channel) {
    notes.push(`${meta.title} turns on by itself once these are set: ${meta.channel.requiredFields.map(field => meta.fields.find(candidate => candidate.key === field)?.label ?? field).join(', ')}. Clearing one turns it off.`);
  }
  if (key === WIRO_PROJECT_CREDENTIAL) notes.push(WIRO_PROJECT_NOTE);
  const nextAction = key === WIRO_PROJECT_CREDENTIAL
    ? bindProjectStep(agentGuid, 'Connect a Wiro project to this agent.')
    : undefined;

  const lines = [
    `## ${meta.title} (${key})`,
    '',
    status
      ? `**On this agent:** ${status.connected ? 'connected' : status.filled ? 'set' : 'not complete'}${status.missingFields.length > 0 ? `; missing ${status.missingFields.join(', ')}` : ''}`
      : `**On this agent:** ${row ? 'not set yet' : 'could not be read'}`,
    '',
    '### Fields',
    '',
    ...meta.fields.flatMap(field => fieldLines(field)),
    ...(notes.length > 0 ? ['', ...notes.map(note => `- ${note}`)] : []),
  ];

  return {
    content: [{ type: 'text' as const, text: lines.join('\n') }],
    structuredContent: {
      agentGuid,
      mode: 'describe' as const,
      credential: {
        key,
        title: meta.title,
        kind,
        fields,
        ...(meta.channel ? { channel: meta.channel } : {}),
        status,
      },
      ...(row ? { agentStatus: agentStatusLabel(agentStatusOf(row)) } : {}),
      notes,
      ...(nextAction ? { nextAction } : {}),
    },
  };
}
