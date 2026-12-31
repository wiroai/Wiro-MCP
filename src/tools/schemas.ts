import { z } from 'zod';
import { quotedSpan } from '../utils/quoted-text.js';

// Other names assistants try for an argument, written as argumentKey() writes them.
const ARGUMENT_ALIASES: Record<string, string[]> = {
  taskid: ['id', 'task', 'taskguid', 'guid'],
  tasktoken: ['token', 'accesstoken', 'socketaccesstoken'],
  wait_seconds: ['timeout', 'timeoutseconds', 'wait', 'waittime'],
  timeout_seconds: ['timeout', 'waitseconds', 'waittime'],
  start: ['offset', 'skip'],
  limit: ['count', 'size', 'pagesize'],
  model: ['modelslug', 'models'],
  workflow: ['slug', 'fullslug', 'workflowslug'],
  params: ['parameters', 'input', 'inputs', 'args', 'arguments'],
  input: ['inputs', 'params', 'parameters', 'args', 'arguments'],
  session: ['sessionid', 'sessionkey', 'sessionname', 'conversation', 'conversationid'],
  attachment_urls: ['attachments', 'attachment', 'files', 'images', 'urls'],
  recent_transactions: ['transactions', 'transactioncount'],
  search: ['query', 'q', 'keywords'],
  workflowtoken: ['token', 'runtoken', 'run'],
  breakpoint_node_id: ['breakpoint', 'breakpointnode', 'stopafter'],
  project_id: ['project', 'id'],
  // Controls: Spend Limits, Model Access, Data Retention, PII Protection and Data Storage.
  amount_usd: ['amount', 'usd', 'cap', 'limit', 'spendlimit', 'limitusd', 'max', 'maxusd', 'budget'],
  alert_percent: ['alert', 'alertpct', 'alertpercentage', 'threshold', 'alertthreshold', 'alertat'],
  member: ['email', 'useruuid', 'user', 'uuid', 'userid', 'memberid', 'memberemail', 'memberuuid'],
  group: ['department', 'departmentname', 'departmentguid', 'groupname', 'groupguid'],
  new_name: ['rename', 'renameto', 'name'],
  add_members: ['members', 'people', 'add', 'memberstoadd', 'users'],
  remove_members: ['remove', 'memberstoremove', 'takeout'],
  project: ['projectid', 'apikey', 'key', 'projectname'],
  agent: ['agentguid', 'useragentguid', 'agentid', 'agentname'],
  surface: ['channel', 'source', 'via', 'wayin'],
  period: ['interval', 'window', 'resetperiod'],
  limit_guid: ['limitid', 'guid', 'id'],
  rule_guid: ['ruleid', 'guid', 'id'],
  everything_else: ['access', 'default', 'defaultaccess', 'others', 'rest', 'fallback'],
  categories: ['category', 'families'],
  models: ['model', 'modellist'],
  keep_seconds: ['seconds', 'keep', 'keepfor', 'keepdays', 'retention', 'retentionseconds', 'retentiondays', 'ttl', 'duration', 'time', 'days', 'hours', 'minutes', 'deleteafter'],
  earlier: ['earlierruns', 'past', 'pastruns', 'existing', 'existingruns', 'old', 'oldruns', 'includeearlier', 'retroactive'],
  location: ['region', 'place', 'city', 'where', 'storedin'],
  storage: ['storageguid', 'storageid', 'storagename', 'copyto', 'destination'],
  copies: ['copy', 'copywhat', 'what', 'files'],
  updated_at: ['version'],
  summary_id: ['summaryid', 'digest', 'confirmdigest', 'summarydigest', 'changeid'],
  usage: ['spending', 'breakdown'],
  members: ['team', 'teammembers'],
  // An approval card's answer.
  messageguid: ['messageid', 'message', 'msgid', 'msgguid'],
  cardid: ['card', 'approvalid', 'approval', 'approvalcard'],
  answer: ['action', 'decision', 'choice', 'response'],
  // Connector permissions.
  tools: ['actions', 'action', 'tool', 'overrides'],
};

function argumentKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** The argument a wrong name most likely means, among the ones the tool takes. */
function rightArgument(name: string, known: string[]): string | undefined {
  const key = argumentKey(name);
  return known.find(candidate => argumentKey(candidate) === key)
    ?? known.find(candidate => ARGUMENT_ALIASES[candidate]?.includes(key));
}

function unknownArgumentsText(names: string[], known: string[], hint: string): string {
  const named = names.map(name => {
    const right = rightArgument(name, known);
    return right ? `${quotedSpan(name)} (use \`${right}\`)` : quotedSpan(name);
  });
  return `Unknown argument${names.length > 1 ? 's' : ''} ${named.join(', ')}. This tool takes `
    + `${known.map(key => `\`${key}\``).join(', ')}. Nothing was run.${hint ? ` ${hint}` : ''}`;
}

/**
 * An input schema that refuses an argument it does not know instead of dropping
 * it, naming the right one. The advertised schema stays the same: it already
 * says additionalProperties false.
 */
export function strictInput<T extends z.ZodRawShape>(shape: T, hint = '') {
  const schema = z.strictObject(shape, {
    // Any other issue keeps Zod's own message.
    error: issue => issue.code === 'unrecognized_keys'
      ? unknownArgumentsText(issue.keys, Object.keys(shape), hint)
      : undefined,
  });
  // A client that adds toolCallId to the arguments also adds other keys of its
  // own, and the assistant cannot take them out, so only the known ones are read.
  const run = schema._zod.run;
  schema._zod.run = (payload, context) => {
    const data = payload.value;
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || !Object.hasOwn(data, 'toolCallId') || Object.hasOwn(shape, 'toolCallId')) {
      return run(payload, context);
    }
    return run({
      ...payload,
      value: Object.fromEntries(Object.entries(data).filter(([key]) => Object.hasOwn(shape, key))),
    }, context);
  };
  return schema;
}

export const taskStateSchema = z.enum([
  'submitted',
  'running',
  'completed',
  'failed',
  'cancelled',
]);

export const nextActionSchema = z.object({
  tool: z.string(),
  arguments: z.record(z.string(), z.unknown()),
  reason: z.string(),
});

/**
 * The task tools' descriptions end with this. Some clients show the model a
 * result's structured content before its text, and a model's function tools
 * carry a description but no output schema, so the description is where it
 * learns which of the two statuses to pass on.
 */
export const TASK_STATUS_WORDS = 'Tell a person a task\'s status as its Status line or `task.statusText` says it, '
  + 'never the `task.status` code.';

/** For the tools that return a task's result: what to do when a Data Retention rule of the workspace covers the run. */
export const TASK_RETENTION_WORDS = 'When the result says that a Data Retention rule deletes the run\'s content, save what '
  + 'the user needs before its time is up. When it says the content was deleted, tell the user so and do not run it again '
  + 'for that.';

export const taskReferenceSchema = z.object({
  id: z.string().optional(),
  token: z.string().optional(),
  model: z.string().optional(),
  status: z.string().optional()
    .describe('The task\'s status code, such as task_postprocess_end, for programs. Tell a person statusText, never this code.'),
  statusText: z.string().optional()
    .describe('The task\'s status in words, such as Completed, Failed or Running: producing output, as the Status line '
      + 'says it. This is what to tell a person.'),
  exitCode: z.string().optional(),
  durationSeconds: z.number().nullable().optional(),
  costUsd: z.number().nullable().optional()
    .describe('The model\'s list price for this task.'),
  chargedUsd: z.number().nullable().optional()
    .describe('What the payer was charged, after any discount.'),
});

export const taskFinishReasonSchema = z.enum([
  'stop',
  'tool_calls',
  'length',
  'content_filter',
  'error',
]);

export const taskToolCallStatusSchema = z.enum([
  'in_progress',
  'completed',
  'incomplete',
]);

const usageCounterSchema = z.number()
  .int()
  .nonnegative()
  .max(1_000_000_000_000_000);

export const taskUsageSchema = z.object({
  input_tokens: usageCounterSchema,
  input_tokens_details: z.object({
    cached_tokens: usageCounterSchema.optional(),
    cache_write_tokens: usageCounterSchema.optional(),
    cache_write_5m_tokens: usageCounterSchema.optional(),
    cache_write_1h_tokens: usageCounterSchema.optional(),
    text_tokens: usageCounterSchema.optional(),
    audio_tokens: usageCounterSchema.optional(),
    image_tokens: usageCounterSchema.optional(),
    video_tokens: usageCounterSchema.optional(),
  }).optional(),
  output_tokens: usageCounterSchema,
  output_tokens_details: z.object({
    reasoning_tokens: usageCounterSchema.optional(),
    text_tokens: usageCounterSchema.optional(),
    audio_tokens: usageCounterSchema.optional(),
    image_tokens: usageCounterSchema.optional(),
    video_tokens: usageCounterSchema.optional(),
    accepted_prediction_tokens: usageCounterSchema.optional(),
    rejected_prediction_tokens: usageCounterSchema.optional(),
  }).optional(),
  total_tokens: usageCounterSchema,
  server_tool_use: z.object({
    web_search_requests: usageCounterSchema.optional(),
    web_fetch_requests: usageCounterSchema.optional(),
    code_execution_requests: usageCounterSchema.optional(),
    bash_code_execution_requests: usageCounterSchema.optional(),
    text_editor_code_execution_requests: usageCounterSchema.optional(),
    computer_use_requests: usageCounterSchema.optional(),
    file_search_requests: usageCounterSchema.optional(),
    image_generation_requests: usageCounterSchema.optional(),
  }).optional(),
});

export const taskSegmentSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.enum(['thinking', 'answer']),
    text: z.string(),
  }),
  z.object({
    type: z.literal('function_call'),
    id: z.string(),
    call_id: z.string(),
    name: z.string(),
    arguments: z.string(),
    status: taskToolCallStatusSchema,
  }),
  z.object({
    type: z.literal('custom_tool_call'),
    id: z.string(),
    call_id: z.string(),
    name: z.string(),
    input: z.string(),
    status: taskToolCallStatusSchema,
  }),
]);

export const taskOutputSchema = z.object({
  name: z.string().optional(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  // A link keeps the file name the model wrote, so no uri format is declared.
  url: z.string().optional(),
  kind: z.enum(['image', 'video', 'audio', 'text', 'file']),
  text: z.string().optional(),
  segments: z.array(taskSegmentSchema).optional(),
  finishreason: taskFinishReasonSchema.optional(),
  usage: taskUsageSchema.optional(),
});

// run_model's, get_task's and wait_for_task's result. The top object is loose (no additionalProperties: false in the
// listing), as get_model_schema's is: a client keeps the output schema it listed, so one that lists this version
// also takes a key a later version adds at the top (tests/output-schema-new-keys.test.mjs). An LLM run's warnings are
// such a key: this version shows them in the text only, since a client that listed an earlier version, whose top
// object was strict, would refuse the whole result over them (tests/run-warnings.test.mjs).
export const taskResultOutputSchema = z.object({
  state: taskStateSchema,
  task: taskReferenceSchema,
  outputs: z.array(taskOutputSchema),
  response: z.string().optional(),
  error: z.string().optional(),
  nextAction: nextActionSchema.optional(),
  reused: z.boolean().optional()
    .describe('True when run_model continued the task of an identical earlier call whose answer did not reach the client, instead of starting and billing a new task.'),
  dataRetention: z.object({
    keepSeconds: z.number().int().nonnegative().optional()
      .describe('How long the run\'s answer and files are kept after it ends, in seconds; 0 is right away.'),
    contentDeletedAt: z.string().optional()
      .describe('When they were deleted. The result has no answer and no outputs then, whatever its state, and nothing brings them back.'),
    note: z.string(),
  }).loose().optional()
    .describe('Only on a run that a Data Retention rule of the workspace covers. Save what the user needs before its time is up, and do not run it again only because its content is gone.'),
}).loose();

const taskListItemOutputSchema = taskOutputSchema.omit({
  text: true,
  segments: true,
  finishreason: true,
});

export const taskListOutputSchema = {
  tasks: z.array(z.object({
    state: taskStateSchema,
    task: taskReferenceSchema,
    outputs: z.array(taskListItemOutputSchema),
  })),
  total: z.number().int().nonnegative(),
  start: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  nextStart: z.number().int().nonnegative().nullable(),
  nextAction: nextActionSchema.optional(),
};

export const modelSummarySchema = z.object({
  slug: z.string(),
  title: z.string(),
  description: z.string().optional(),
  categories: z.array(z.string()),
  pricing: z.string().optional(),
  estimatedCostUsd: z.number().nullable().optional()
    .describe('Estimated USD cost of one run: the average of past runs for a model billed by run time, or the listed estimate of a price set when the run ends. Null when there is no such estimate, as for a model priced by its options: see pricing.'),
  discountPercent: z.number().optional()
    .describe('Your discount on this model, in percent. Below 100 it comes off the part of a charge paid from deposits; coupon credit and store revenue pay first, at the list price in pricing. At 100 a run is free: nothing is taken from any balance, and the run starts with any balance.'),
});

export const modelListOutputSchema = {
  models: z.array(modelSummarySchema),
  total: z.number().int().nonnegative(),
  start: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  nextStart: z.number().int().nonnegative().nullable(),
  searchUsed: z.string().optional()
    .describe('Set when no model matched every search word: the part of the search the results are for.'),
  ignoredWords: z.array(z.string()).optional()
    .describe('Set when no model matched every search word: the words the results leave out.'),
  nextAction: nextActionSchema.optional(),
};

// get_model_schema's objects take keys a later version adds (`.loose()`, no additionalProperties: false in the listed
// schema): an MCP client keeps each tool's output schema from its listing and refuses a result with a key it lacks,
// so a client that listed one version keeps working on the next one's new fields (2.2.0).
export const modelParameterSchema = z.object({
  id: z.string(),
  type: z.string(),
  label: z.string(),
  description: z.string().optional(),
  default: z.string().optional()
    .describe('What a run uses when the parameter is left out.'),
  sample: z.string().optional()
    .describe('The value from the model\'s page. A workflow step that leaves the parameter out gets it. A run does not: it leaves an optional parameter empty (a seed is picked at random) and refuses a required one that is left out.'),
  required: z.boolean()
    .describe('Whether a run must send it. With `showWhen`, only while the parameter applies.'),
  placeholder: z.string().optional(),
  note: z.string().optional(),
  options: z.array(z.object({
    label: z.string(),
    value: z.string(),
  }).loose()),
  min: z.number().optional(),
  max: z.number().optional(),
  step: z.number().optional(),
  maxFiles: z.number().int().positive().optional()
    .describe('A file field\'s limit: the most files a run or a workflow step takes in it. Left out when the field takes any number.'),
  maxFilesByOption: z.array(z.object({
    parameter: z.string(),
    value: z.string(),
    maxFiles: z.number().int().positive(),
  }).loose()).optional()
    .describe('Choices of another field that let a run (run_model) take more files in this one: while `parameter` is `value`, a run takes up to this maxFiles. A workflow step takes maxFiles whatever the choice.'),
  showWhen: z.record(z.string(), z.array(z.string())).optional()
    .describe('Set when the parameter applies only while other parameters hold given values: each key is a parameter id, any of its values counts, and every key must hold, such as {"voice": ["Audio"]}. Otherwise leave it out: a run does not ask for it, even when it is required.'),
  advanced: z.boolean(),
  jsonSchema: z.record(z.string(), z.unknown()).optional(),
}).loose();

export const modelDetailOutputSchema = {
  model: modelSummarySchema.extend({
    pricingNotes: z.array(z.string()).optional()
      .describe('Notes from the model\'s price list, as its page shows them, such as the rates behind a price or the setting it applies to.'),
    parameters: z.array(z.object({
      title: z.string(),
      items: z.array(modelParameterSchema),
    }).loose()),
    // Workflow utilities only: the output ports other steps can reference.
    outputs: z.array(z.object({
      id: z.string(),
      label: z.string(),
      type: z.string(),
    }).loose()).optional(),
    dynamicOutputs: z.boolean().optional(),
  }).loose(),
  nextAction: nextActionSchema,
};

export const exploreOutputSchema = {
  categories: z.array(z.object({
    title: z.string(),
    total: z.number().int().nonnegative(),
    models: z.array(modelSummarySchema),
  })),
  nextAction: nextActionSchema.optional(),
};

export const taskPriceOutputSchema = {
  state: taskStateSchema,
  task: taskReferenceSchema,
  billed: z.boolean().nullable(),
  costUsd: z.number().nullable()
    .describe('The amount charged so far; null while the task is active or a successful task\'s charge is not recorded yet. While billed is null, a later charge is still possible.'),
  nextAction: nextActionSchema.optional(),
};

export const taskActionOutputSchema = {
  action: z.enum(['cancel', 'kill']),
  success: z.boolean(),
  task: z.object({
    id: z.string().optional(),
    token: z.string().optional(),
  }),
  message: z.string(),
};

export const uploadedFileOutputSchema = {
  file: z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    sizeBytes: z.number().int().nonnegative().nullable(),
    url: z.string(),
  }),
};

export const docsSearchOutputSchema = {
  query: z.string(),
  matches: z.array(z.object({
    title: z.string(),
    text: z.string(),
  })),
  docsUrl: z.url(),
};

const changeModelSchema = z.object({
  model: z.string().describe('The model, as owner/model.'),
  title: z.string(),
});

const changePricesSchema = z.object({
  price: z.number().optional(),
  priceExtra: z.number().optional(),
  priceInput: z.number().optional(),
}).loose();

export const modelChangesOutputSchema = {
  priceChanges: z.array(changeModelSchema.extend({
    status: z.enum(['scheduled', 'applied'])
      .describe('scheduled: the new prices apply to runs that start from effectiveAt. applied: they apply since then.'),
    effectiveAt: z.string().describe('When the new prices take effect, ISO 8601 in UTC.'),
    percent: z.number().nullable().describe('The change in percent when every price moved by it, else null.'),
    direction: z.enum(['increase', 'decrease', 'mixed']),
    prices: z.array(z.object({
      settings: z.string().describe('The settings this price is for, such as "resolution 720p"; empty for a model with one price.'),
      unit: z.string().describe('What the price counts, such as "per run" or "per second of output video".'),
      from: changePricesSchema,
      to: changePricesSchema,
    }).loose()),
    rates: z.array(z.object({
      settings: z.string().describe('The settings this price is for, such as "resolution 1080p"; empty for a model with one price.'),
      unit: z.string().describe('What the price counts, such as "set when the run ends" or "per conversation turn".'),
      percent: z.number().describe('The percent this price moves by. It is worked out by the run, so it has no number before one.'),
      note: z.string().optional().describe('The rates the run is priced by from the change, as the model page writes them, when the change rewrites them.'),
    }).loose()).describe('Prices the run works out (a reported price, a live session\'s turns) that move by a percent.'),
  }).loose()),
  retiring: z.array(changeModelSchema.extend({
    retiresAt: z.string().describe('When new runs start being refused, ISO 8601 in UTC.'),
    successor: changeModelSchema.nullable().describe('The model to use instead, when one is named.'),
  }).loose()),
};

export const modelRegionsOutputSchema = {
  regions: z.array(z.object({
    region: z.string().describe('The region\'s id, for `region`.'),
    name: z.string(),
    location: z.string().nullable().describe('Where it is; null when the provider\'s API names no region.'),
    hostedBy: z.enum(['wiro', 'provider'])
      .describe('wiro: servers that Wiro operates. provider: the region of the model provider\'s API that Wiro calls.'),
    models: z.number().int().describe('How many models run there, of those the category and the search leave.'),
  }).loose()),
  total: z.number().int().describe('How many models match.'),
  models: z.array(changeModelSchema.extend({
    categories: z.array(z.string()),
    regions: z.array(z.string()).describe('The ids of the regions it runs in.'),
  }).loose()).describe('The matching models; empty when no region, category or search was given.'),
  nextStart: z.number().int().nullable().describe('The `start` of the next page, null on the last one.'),
};
