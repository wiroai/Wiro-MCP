import type {
  ExploreCategory,
  FileUploadItem,
  Task,
  TaskFinishReason,
  TaskOutput,
  TaskSegment,
  TaskUsage,
  ToolListItem,
} from '../types.js';
import {
  allParameterItems,
  discountPercent,
  fileLimit,
  formatPricing,
  listedEstimate,
  parameterFallback,
  parameterRange,
  pricingNotes,
  showWhen,
  shownParameterGroups,
  taskStatusText,
  toParameterOption,
} from './format.js';
import {
  isToolCallSegment,
  normalizeTaskRawContent,
} from './task-segments.js';
import { isProtectedPiiLevel, type PiiLevel } from './pii.js';
import { resultRetention, retentionView, type ResultRetention } from './retention.js';

export type TaskState =
  | 'submitted'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export interface NextAction {
  tool: string;
  arguments: Record<string, unknown>;
  reason: string;
}

export interface StructuredTaskOutput {
  name?: string;
  mimeType: string;
  sizeBytes: number | null;
  url?: string;
  kind: 'image' | 'video' | 'audio' | 'text' | 'file';
  text?: string;
  segments?: TaskSegment[];
  finishreason?: TaskFinishReason;
  usage?: TaskUsage;
}

type TaskOutputProjectionState = 'none' | 'valid' | 'invalid';

interface TaskOutputProjection {
  output: StructuredTaskOutput;
  state: TaskOutputProjectionState;
}

export interface StructuredTaskReference {
  id?: string;
  token?: string;
  model?: string;
  /** Wiro's status code, such as task_postprocess_end, for programs. */
  status?: string;
  /** The same status in words, as the text's Status line says it: what an assistant tells a person. */
  statusText?: string;
  exitCode?: string;
  durationSeconds?: number | null;
  costUsd?: number | null;
  chargedUsd?: number | null;
}

export interface StructuredTaskResult {
  [key: string]: unknown;
  state: TaskState;
  task: StructuredTaskReference;
  outputs: StructuredTaskOutput[];
  response?: string;
  error?: string;
  /** Only on a run a Data Retention rule covers: how long its content stays, or when it was deleted. */
  dataRetention?: Record<string, unknown>;
  nextAction?: NextAction;
}

export interface StructuredModelSummary {
  slug: string;
  title: string;
  description?: string;
  categories: string[];
  pricing?: string;
  estimatedCostUsd?: number | null;
  discountPercent?: number;
}

export type TaskContentBlock =
  | {
    type: 'text';
    text: string;
    annotations?: {
      audience?: Array<'assistant' | 'user'>;
      priority?: number;
    };
  }
  | {
    type: 'resource_link';
    uri: string;
    name: string;
    description?: string;
    mimeType?: string;
    annotations?: {
      audience?: Array<'assistant' | 'user'>;
      priority?: number;
    };
  };

export function getTaskState(task: Task): TaskState {
  if (task.status === 'task_cancel') return 'cancelled';
  if (task.status === 'task_postprocess_end') {
    return task.pexit === '0' ? 'completed' : 'failed';
  }
  return 'running';
}

export function toTaskReference(
  task?: Task,
  fallback: { taskid?: string; tasktoken?: string; model?: string } = {},
): StructuredTaskReference {
  const model = task?.modelslugowner && task.modelslugproject
    ? `${task.modelslugowner}/${task.modelslugproject}`
    : fallback.model;
  const durationSeconds = parseNullableNumber(task?.elapsedseconds);
  const costUsd = parseNullableNumber(task?.totalcost);
  // What the payer was charged after any discount; absent until Wiro bills it.
  const chargedUsd = task?.chargedcost === null || task?.chargedcost === undefined
    ? undefined
    : parseNullableNumber(String(task.chargedcost));

  const status = asOptionalString(task?.status);

  return compact({
    id: asOptionalString(task?.id || fallback.taskid),
    token: asOptionalString(
      task?.socketaccesstoken || fallback.tasktoken,
    ),
    model,
    status,
    // Some clients show the model this result before the text, so the words
    // sit beside the code: an assistant passed the code on to the person.
    statusText: task && status ? taskStatusText(task) : undefined,
    exitCode: asOptionalString(task?.pexit || undefined),
    durationSeconds,
    costUsd,
    chargedUsd,
  });
}

export function toStructuredTaskResult(
  task: Task,
  fallback: { taskid?: string; tasktoken?: string; model?: string; piiLevel?: PiiLevel } = {},
): StructuredTaskResult {
  const state = getTaskState(task);
  const requireCompleteTurn = state !== 'running';
  const outputProjections = task.outputs?.map(
    output => toStructuredTaskOutputProjection(output, requireCompleteTurn),
  ) ?? [];
  const hasInvalidProjection = outputProjections.some(
    projection => projection.state === 'invalid',
  );
  const typedProjection = outputProjections.find(
    projection => projection.state === 'valid'
      && projection.output.segments !== undefined,
  ) ?? outputProjections.find(projection => projection.state === 'valid');
  const result: StructuredTaskResult = {
    state,
    task: toTaskReference(task, fallback),
    outputs: outputProjections.map(projection => projection.output),
  };

  if (!hasInvalidProjection && typedProjection) {
    const answer = (typedProjection.output.segments ?? [])
      .flatMap(segment => segment.type === 'answer' ? [segment.text] : [])
      .join('');
    if (answer) result.response = answer;
  } else if (!hasInvalidProjection && task.debugoutput) {
    result.response = task.debugoutput;
  }
  if (task.debugerror) result.error = task.debugerror;
  const retention = resultRetention(task, state !== 'running');
  if (retention) result.dataRetention = retentionView(retention);
  // The level the run used: the caller's, else the one the task's row says ("ai", "client" or "live"; a row stored
  // before Wiro kept the level says only true, and goes at "ai").
  const rowLevel = task.piiprotection;
  const piiLevel = isProtectedPiiLevel(fallback.piiLevel) ? fallback.piiLevel : typeof rowLevel === 'string' && isProtectedPiiLevel(rowLevel) ? rowLevel : rowLevel === true ? 'ai' : undefined;
  if (!hasInvalidProjection && state === 'running') {
    result.nextAction = createWaitNextAction(result.task, piiLevel);
  } else if (!hasInvalidProjection && state === 'completed') {
    const continuation = createToolContinuationNextAction(
      result.task,
      result.outputs,
      task.parameters,
      piiLevel,
    );
    if (continuation) result.nextAction = continuation;
  }

  return result;
}

export function toPendingTaskResult(params: {
  taskid?: string;
  tasktoken?: string;
  model?: string;
  status?: string;
  task?: Task;
  reason?: string;
  piiLevel?: PiiLevel;
  retention?: ResultRetention;
}): StructuredTaskResult {
  const taskReference = params.task
    ? toTaskReference(params.task, params)
    : compact({
      id: params.taskid,
      token: params.tasktoken,
      model: params.model,
      status: params.status,
      statusText: params.status ? taskStatusText({ status: params.status }) : undefined,
    });

  return {
    state: params.status ? 'running' : 'submitted',
    task: taskReference,
    outputs: [],
    ...(params.reason ? { error: params.reason } : {}),
    ...(params.retention ? { dataRetention: retentionView(params.retention) } : {}),
    nextAction: createWaitNextAction(taskReference, isProtectedPiiLevel(params.piiLevel) ? params.piiLevel : undefined),
  };
}

export function createTaskContent(text: string, task?: Task): TaskContentBlock[] {
  const content: TaskContentBlock[] = [{ type: 'text', text }];
  const linkedOutputs = (task?.outputs ?? []).filter(output => output.url);

  if (task && getTaskState(task) === 'completed' && linkedOutputs.length > 0) {
    content.push({
      type: 'text',
      text: 'Present every generated media output in your user-facing response now. '
        + 'For images, render the resource URL inline with Markdown image syntax and '
        + 'keep it clickable. For video, audio, and other files, provide a clickable '
        + 'link. Do not return only task metadata or merely say that media was generated.',
      annotations: {
        audience: ['assistant'],
        priority: 1,
      },
    });
  }

  for (const output of linkedOutputs) {
    content.push({
      type: 'resource_link',
      uri: output.url!,
      name: output.name || 'Wiro output',
      description: 'Generated by Wiro. Present this media in the user-facing response.',
      ...(output.contenttype ? { mimeType: output.contenttype } : {}),
      annotations: {
        audience: ['user', 'assistant'],
        priority: 1,
      },
    });
  }

  return content;
}

export function toStructuredModel(model: ToolListItem): StructuredModelSummary {
  // estimatedCostUsd is a positive estimate of one run, or null when there is
  // none. A price list gives its own (see listedEstimate); otherwise
  // approximatelycost averages past runs, and 0 there means no estimate.
  const listed = listedEstimate(model);
  const estimate = listed === undefined ? parseNullableNumber(model.approximatelycost) : listed;
  const estimatedCost = typeof estimate === 'number' && estimate <= 0 ? null : estimate;
  const pricing = formatPricing(model);

  return compact({
    slug: `${model.cleanslugowner}/${model.cleanslugproject}`,
    title: model.title || `${model.cleanslugowner}/${model.cleanslugproject}`,
    description: model.seodescription || model.description || undefined,
    categories: model.categories?.filter(category => category !== 'tool') ?? [],
    pricing: pricing || undefined,
    estimatedCostUsd: estimatedCost,
    discountPercent: discountPercent(model) ?? undefined,
  });
}

export function toStructuredModelDetail(model: ToolListItem): {
  model: StructuredModelSummary & {
    pricingNotes?: string[];
    parameters: Array<{
      title: string;
      items: Array<{
        id: string;
        type: string;
        label: string;
        description?: string;
        default?: string;
        sample?: string;
        required: boolean;
        placeholder?: string;
        note?: string;
        options: Array<{ label: string; value: string }>;
        min?: number;
        max?: number;
        step?: number;
        maxFiles?: number;
        maxFilesByOption?: Array<{ parameter: string; value: string; maxFiles: number }>;
        showWhen?: Record<string, string[]>;
        advanced: boolean;
        jsonSchema?: Record<string, unknown>;
      }>;
    }>;
  };
  nextAction: NextAction;
} {
  const summary = toStructuredModel(model);
  const everyItem = allParameterItems(model.parameters);
  // A price question is answered here, so the price is checked against the
  // model's settings and carries the rules that the short search line leaves
  // out, such as how pixels are counted.
  const pricing = formatPricing(model, true);
  const notes = pricingNotes(model);
  return {
    model: {
      ...summary,
      ...(pricing ? { pricing } : {}),
      ...(notes.length > 0 ? { pricingNotes: notes } : {}),
      parameters: shownParameterGroups(model.parameters).map(group => ({
        title: group.title || '',
        items: group.items.map(item => compact({
          id: String(item.id),
          type: String(item.type),
          label: item.label ? String(item.label) : String(item.id),
          description: item.description || undefined,
          ...parameterFallback(item),
          required: item.required === true || String(item.required) === 'true',
          placeholder: item.placeholder == null ? undefined : String(item.placeholder),
          note: item.note == null ? undefined : String(item.note),
          options: (item.options ?? []).map(toParameterOption),
          ...parameterRange(item),
          ...fileLimit(item, everyItem),
          showWhen: showWhen(item),
          advanced: item.advanced === true || String(item.advanced) === 'true',
          jsonSchema: parseJsonObject(item.jsonschema),
        })),
      })),
    },
    nextAction: {
      tool: 'run_model',
      arguments: {
        model: summary.slug,
        params: {},
      },
      reason: 'When the user asked for a run, fill the required model parameters, then submit one generation. A price question needs no run.',
    },
  };
}

export function toStructuredExplore(categories: ExploreCategory[]): {
  categories: Array<{
    title: string;
    total: number;
    models: StructuredModelSummary[];
  }>;
  nextAction?: NextAction;
} {
  const structuredCategories = categories
    .filter(category => category.tools?.length)
    .map(category => ({
      title: category.title || 'Models',
      total: nonNegativeInteger(category.total, category.tools.length),
      models: category.tools.map(tool => ({
        slug: `${tool.cleanslugowner}/${tool.cleanslugproject}`,
        title: `${tool.cleanslugowner}/${tool.cleanslugproject}`,
        description: tool.description || undefined,
        categories: tool.categories?.filter(categoryName => categoryName !== 'tool') ?? [],
      })),
    }));
  const firstModel = structuredCategories[0]?.models[0];

  return {
    categories: structuredCategories,
    ...(firstModel
      ? {
        nextAction: {
          tool: 'get_model_schema',
          arguments: { model: firstModel.slug },
          reason: 'Inspect a model schema before running it.',
        },
      }
      : {}),
  };
}

export function toStructuredFile(file: FileUploadItem): {
  id: string;
  name: string;
  mimeType: string;
  sizeBytes: number | null;
  url: string;
} {
  return {
    id: String(file.id),
    name: String(file.name),
    mimeType: file.contenttype || 'application/octet-stream',
    sizeBytes: parseNullableInteger(file.size),
    url: file.url,
  };
}

function toStructuredTaskOutputProjection(
  output: TaskOutput,
  requireCompleteTurn: boolean,
): TaskOutputProjection {
  const normalized = normalizeTaskRawContent(
    output.contenttype === 'raw' ? output.content : undefined,
    { requireCompleteTurn },
  );
  const hasTypedProjection = output.contenttype === 'raw' && (
    normalized.hasSegments
    || normalized.malformed
    || normalized.finishreason !== undefined
    || normalized.usage !== undefined
  );
  const state: TaskOutputProjectionState = normalized.malformed
    ? 'invalid'
    : hasTypedProjection
      ? 'valid'
      : 'none';
  const segmentText = state === 'valid' && normalized.hasSegments
    ? normalized.segments
      .flatMap(segment => segment.type === 'answer' ? [segment.text] : [])
      .join('')
    : '';
  const rawText = state === 'valid'
    ? segmentText || undefined
    : state === 'none'
      ? getLegacyTaskOutputText(output)
      : undefined;
  const mimeType = output.contenttype === 'raw'
    ? 'text/plain'
    : output.contenttype || 'application/octet-stream';

  return {
    state,
    output: compact({
      name: output.name,
      mimeType,
      sizeBytes: parseNullableInteger(output.size),
      url: output.url,
      kind: getOutputKind(mimeType, rawText),
      text: rawText,
      segments: state === 'valid' && normalized.hasSegments
        ? normalized.segments
        : undefined,
      finishreason: state === 'valid' ? normalized.finishreason : undefined,
      usage: state === 'valid' ? normalized.usage : undefined,
    }),
  };
}

function getLegacyTaskOutputText(output: TaskOutput): string | undefined {
  const answers = output.content?.answer;
  if (Array.isArray(answers)
    && answers.every(answer => typeof answer === 'string')) {
    const text = answers.join('\n');
    if (text) return text;
  }
  return typeof output.content?.raw === 'string' && output.content.raw
    ? output.content.raw
    : undefined;
}

function getOutputKind(
  mimeType: string,
  text?: string,
): StructuredTaskOutput['kind'] {
  if (text || mimeType.startsWith('text/')) return 'text';
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return 'file';
}

function createWaitNextAction(task: StructuredTaskReference, piiLevel?: PiiLevel): NextAction {
  const args: Record<string, unknown> = {};
  if (task.token) args.tasktoken = task.token;
  else if (task.id) args.taskid = task.id;
  // A protected run's level goes with the wait, so its tool-call continuation keeps it.
  if (piiLevel) args.pii_protection = piiLevel;

  return {
    tool: 'wait_for_task',
    arguments: args,
    reason: 'Continue this exact task. Do not call run_model again.',
  };
}

function createToolContinuationNextAction(
  task: StructuredTaskReference,
  outputs: StructuredTaskOutput[],
  parameters: Record<string, unknown>,
  piiLevel: PiiLevel | undefined,
): NextAction | undefined {
  if (!task.token || !task.model) return undefined;

  const calls = outputs.flatMap(output => {
    if (output.finishreason !== 'tool_calls') {
      return [];
    }
    return (output.segments ?? [])
      .filter(isToolCallSegment)
      .filter(call => call.status === 'completed');
  });
  if (calls.length === 0) return undefined;

  const continuationParams: Record<string, unknown> = {
    previousTaskToken: task.token,
    toolOutputs: calls.map(call => ({
      call_id: call.call_id,
      output: '<tool result>',
    })),
  };
  const sessionValue = parameters.session_id;
  if (typeof sessionValue === 'string' && sessionValue.trim().length > 0) {
    continuationParams.session_id = sessionValue;
  }

  // A protected turn's tool outputs are protected too, at the same level: Wiro
  // masks them only when the continuation asks for it again.
  return {
    tool: 'run_model',
    arguments: {
      model: task.model,
      params: continuationParams,
      ...(piiLevel ? { pii_protection: piiLevel } : {}),
    },
    reason: 'Execute each completed tool call, replace every `<tool result>` '
      + 'placeholder with that call’s result, then continue this task once.',
  };
}

function parseNullableNumber(value?: string): number | null | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseNullableInteger(value?: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function finiteNumber(value?: number): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  const parsed = Number.parseInt(String(value), 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function asOptionalString(value: unknown): string | undefined {
  return value === undefined || value === null || value === ''
    ? undefined
    : String(value);
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  let parsed = value;
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : undefined;
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, item]) => item !== undefined),
  ) as T;
}
