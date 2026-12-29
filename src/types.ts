export interface WiroCredentials {
  apiKey: string;
  apiSecret?: string;
}

export interface SearchModelsParams {
  search?: string;
  categories?: string[];
  slugowner?: string;
  start?: number;
  limit?: number;
  sort?: string;
  order?: string;
}

export interface ListTasksParams {
  start?: number;
  limit?: number;
  model?: string;
}

export interface RunModelResult {
  result: boolean;
  errors: Array<{ message: string }>;
  taskid: string;
  socketaccesstoken: string;
  /** With a run key: the task of an earlier identical request, nothing new started. */
  runkeyreused?: boolean;
  /** With `runkeyreused`: seconds since that earlier request. */
  runkeyage?: number;
  /** With a run key: the same request is still creating its task, so this one started nothing. */
  runkeybusy?: boolean;
  /** PII Protection's level for the run, when one above off applied: its text reached the model masked. */
  piiprotection?: 'off' | 'ai' | 'client' | 'live';
  /** With `piiprotection`: how many placeholders the run's text holds. */
  piimasked?: number;
  /** With `piiprotection`: set when the check read only part of a long text, and says how much. */
  piiwarning?: string;
  /** At client and live: what Wiro masked, with each value, given once (Wiro keeps none). */
  piiadded?: Array<{ placeholder: string; kind: string; value: string }>;
  /** At client and live: the name each placeholder of the request's piinew got. */
  piinames?: Record<string, string>;
  /** As a task's keepseconds, where the answer to the run request says it. */
  keepseconds?: number | string | null;
}

export type TaskFinishReason =
  | 'stop'
  | 'tool_calls'
  | 'length'
  | 'content_filter'
  | 'error';

export type TaskToolCallStatus =
  | 'in_progress'
  | 'completed'
  | 'incomplete';

export interface TaskTextSegment {
  type: 'thinking' | 'answer';
  text: string;
}

export interface TaskFunctionCallSegment {
  type: 'function_call';
  id: string;
  call_id: string;
  name: string;
  arguments: string;
  status: TaskToolCallStatus;
}

export interface TaskCustomToolCallSegment {
  type: 'custom_tool_call';
  id: string;
  call_id: string;
  name: string;
  input: string;
  status: TaskToolCallStatus;
}

export type TaskToolCallSegment =
  | TaskFunctionCallSegment
  | TaskCustomToolCallSegment;

export type TaskSegment =
  | TaskTextSegment
  | TaskToolCallSegment;

export interface TaskUsage {
  input_tokens: number;
  input_tokens_details?: Record<string, number>;
  output_tokens: number;
  output_tokens_details?: Record<string, number>;
  total_tokens: number;
  server_tool_use?: Record<string, number>;
}

export interface TaskOutputRawContent {
  prompt?: string;
  raw?: string;
  thinking?: string[] | null;
  answer?: string[] | null;
  segments?: TaskSegment[] | null;
  finishreason?: TaskFinishReason | null;
  usage?: TaskUsage | null;
  /** What the run changed or left out in its inputs, one line each starting with "Warning: "; absent when nothing was. */
  warnings?: string[] | null;
}

export interface TaskOutput {
  name?: string;
  contenttype: string;
  size?: string;
  url?: string;
  content?: TaskOutputRawContent;
}

export interface Task {
  id: string;
  socketaccesstoken: string;
  parameters: Record<string, unknown>;
  status: string;
  pexit: string;
  debugoutput: string;
  debugerror?: string;
  starttime: string;
  endtime: string;
  elapsedseconds: string;
  totalcost: string;
  /** What the payer was charged, after any discount; Wiro sets it once a finished task is billed. */
  chargedcost?: string | number | null;
  /** When a worker took the task (Unix seconds); 0 while it waits in the queue. */
  accepttime?: string | number;
  outputs: TaskOutput[];
  modeldescription?: string;
  modelslugowner?: string;
  modelslugproject?: string;
  /** The level a task's run took PII Protection at ("ai", "client" or "live"; true on a task stored before the level
   * was kept): its turn is continued with it again. */
  piiprotection?: boolean | 'ai' | 'client' | 'live';
  /** Set on a step of a workflow run. */
  workflowrunid?: number | string | null;
  /** Set on a run of a comparison made on wiro.ai. */
  comparisonid?: number | string | null;
  /** How long the run's content is kept after it ends, in seconds, when a Data Retention rule covers it; 0 is right away. */
  keepseconds?: number | string | null;
  /** When a Data Retention rule deleted the run's content (Unix seconds): its parameters, answer and outputs are empty then. */
  erasetime?: number | string | null;
}

export interface TaskDetailResponse {
  result: boolean;
  errors: Array<{ message: string }>;
  total: string;
  tasklist: Task[];
}

export type TaskListResponse = TaskDetailResponse;

// Select rows list options as {value, text} or {value, label}, multiselect rows
// as {id, name}, and model pickers as whole model rows.
export interface ToolParameterOption {
  value?: string | number;
  label?: string;
  text?: string;
  id?: string | number;
  name?: string;
  slugowner?: string;
  slugproject?: string;
}

export interface ToolParameterItem {
  id: string;
  type: string;
  label: string;
  description?: string;
  default?: string;
  /** The catalog default. For some models it is a sample from the model's page. */
  defaultvalue?: unknown;
  /** The form's current value; a checkbox's default. */
  value?: unknown;
  required?: boolean;
  placeholder?: string;
  note?: string;
  options?: ToolParameterOption[];
  /** Set when the options are loaded from a list, such as the models of a category, so `options` may not hold them all. */
  optionsLoad?: unknown;
  min?: number;
  max?: number;
  step?: number;
  /** The range as Tool/Detail sends it, as text; empty when there is none. */
  minvalue?: string | number;
  maxvalue?: string | number;
  incrementby?: string | number;
  advanced?: boolean;
  /**
   * Kept for callers that already send it, not offered: a file input's former
   * `{id}Url` / `...UrlMultiple` field after the input took URLs itself. The
   * model page leaves it out, and so does the schema here.
   */
  hidden?: boolean | string;
  jsonschema?: Record<string, unknown> | string | null;
  /**
   * A file field's limit: the most files a run takes in it (null or left out:
   * any number). A select option with an `<id>Count` key, such as
   * `inputImageCount: 2` on an effect, raises it while that option is chosen.
   */
  maxinputlength?: number | string | null;
  /**
   * The field applies only while other fields of the form hold given values: a field id to one value or a list of
   * values, such as `{ "voice": "Text" }` or `{ "voice": ["Text", "Both"] }`, and every entry must hold. Otherwise
   * the model's page hides it and a run does not ask for it, so `required` holds only while it applies.
   */
  showwhen?: unknown;
}

export interface ToolParameterGroup {
  title: string;
  items: ToolParameterItem[];
}

export interface ToolListItem {
  id: string;
  title: string;
  slugowner: string;
  slugproject: string;
  cleanslugowner: string;
  cleanslugproject: string;
  description: string;
  seodescription: string;
  categories: string[];
  image: string;
  computingtime?: string;
  parameters: ToolParameterGroup[] | null;
  readme?: string;
  samples?: string[];
  tags?: string[];
  marketplace?: number;
  dynamicprice?: string;
  cps?: string;
  /** The rate per second of run time a run is billed at when cps is 0 and there is no price list. */
  quegroupcps?: string | number;
  approximatelycost?: string;
  /** The caller's own discount on this model, in percent; null when there is none. */
  discount?: number | string | null;
  seotitle?: string;
  taskstat?: {
    runcount: number;
    successcount: string;
    errorcount: string;
    lastruntime: string;
  };
}

export interface ToolListResponse {
  result: boolean;
  errors: Array<{ message: string }>;
  total: number | string;
  tool: ToolListItem[];
  /** With `searchfallback`: the part of the search the results are for, when no model matched every word. */
  searchused?: string;
  /** With `searchfallback`: the search words the results leave out. */
  searchignored?: string[];
}

export interface ToolDetailResponse {
  result: boolean;
  errors: Array<{ message: string }>;
  tool: ToolListItem[];
}

export interface ExploreItem {
  id: string;
  cleanslugowner: string;
  cleanslugproject: string;
  image: string;
  description: string;
  categories: string[];
  commentcount: string;
  ratedusercount: string;
  averagepoint: string;
  discount?: number | string | null;
}

export interface ExploreCategory {
  id: string;
  title: string;
  tools: ExploreItem[];
  url?: string;
  total?: number;
}

export interface ExploreResponse {
  result: boolean;
  errors: Array<{ message: string }>;
  explore: ExploreCategory[];
}

/** A model as the list of model changes names it. */
export interface ModelChangeModel {
  modelid: string;
  title: string;
  slugowner: string;
  slugproject: string;
  cleanslugowner: string;
  cleanslugproject: string;
}

/** One price of a price change: the option's settings, its price method, and the prices before and after. */
export interface ModelPriceChangeRow {
  inputs: Record<string, string | number>;
  priceMethod: string;
  from: { price?: number; priceExtra?: number; priceInput?: number };
  to: { price?: number; priceExtra?: number; priceInput?: number };
}

/**
 * A price the run works out (a reported price, a live session's turns), which a change moves by a percent: the option's
 * settings, its price method, the percent, and the option's note when the change rewrote its rates.
 */
export interface ModelPriceChangeRate {
  inputs: Record<string, string | number>;
  priceMethod: string;
  percent: number;
  note?: string;
}

/** A price change: scheduled (it takes effect at effectivetime) or applied (it took effect then). */
export interface ModelPriceChange extends ModelChangeModel {
  id: string;
  effectivetime: number;
  status: 'scheduled' | 'applied';
  percent: number | null;
  direction: 'increase' | 'decrease' | 'mixed';
  prices: ModelPriceChangeRow[];
  /** The prices the run works out that the change moves; a Wiro API from before them leaves it out. */
  rates?: ModelPriceChangeRate[];
}

/** A model being retired: new runs are refused from retiretime. */
export interface ModelRetirement extends ModelChangeModel {
  retiretime: number;
  successor: ModelChangeModel | null;
}

export interface ModelChangesResponse {
  result: boolean;
  errors: Array<{ message: string }>;
  retiring: ModelRetirement[];
  pricechanges: ModelPriceChange[];
}

/** A place models run: one where Wiro operates servers, or the region of a model provider's API. */
export interface ModelRegion {
  id: string;
  name: string;
  /** null when the provider's API names no region. */
  location: string | null;
  hostedby: 'wiro' | 'provider';
  /** How many models run there. */
  total: number;
}

/** A model in the list of regions, with the ids of the regions it runs in. */
export interface ModelRegionModel extends ModelChangeModel {
  categories: string[];
  regions: string[];
}

export interface ModelRegionsResponse {
  result: boolean;
  errors: Array<{ message: string }>;
  total: number;
  regions: ModelRegion[];
  models: ModelRegionModel[];
}

export interface FileUploadItem {
  id: string;
  name: string;
  contenttype: string;
  size: string;
  url: string;
}

export interface FileUploadResponse {
  result: boolean;
  errors: Array<{ code: number; message: string }>;
  list: FileUploadItem[];
}

export const TERMINAL_STATUSES = [
  'task_postprocess_end',
  'task_cancel',
] as const;
