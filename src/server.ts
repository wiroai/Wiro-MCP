import { createRequire } from 'node:module';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WiroClient } from './client.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import { registerPrompts } from './prompts.js';
import { registerTools, type RegisterToolsOptions } from './tools/index.js';
import { checkToolsetsOption } from './tools/toolsets.js';

export { WiroClient } from './client.js';
export { SERVER_INSTRUCTIONS } from './instructions.js';
export { registerTools, parseToolsets, TOOLSETS, PRICE_LIST_META_KEY } from './tools/index.js';
export { advertiseJsonSchema2020_12, withJsonSchema2020_12 } from './utils/json-schema-dialect.js';
export type { RegisterToolsOptions, Toolset, ToolHandler, ToolInfo, ToolWrapper } from './tools/index.js';
export type { PriceListRow } from './utils/format.js';
export type {
  Task,
  TaskCustomToolCallSegment,
  TaskFinishReason,
  TaskFunctionCallSegment,
  TaskOutput,
  TaskOutputRawContent,
  TaskSegment,
  TaskTextSegment,
  TaskToolCallSegment,
  TaskToolCallStatus,
  TaskUsage,
  WiroCredentials,
} from './types.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

export interface CreateMcpServerOptions extends RegisterToolsOptions {
  /** Guidance sent to the client when it connects. Defaults to Wiro's own. */
  instructions?: string;
  /**
   * Largest number of array elements and object members one tool call may carry.
   * Defaults to 10000; Infinity turns the check off.
   */
  maxToolInputElements?: number;
}

export function createMcpServer(
  client: WiroClient,
  options: CreateMcpServerOptions = {},
): McpServer {
  // Read once: the tools and the prompts load from the same checked list.
  const toolsets = checkToolsetsOption(options.toolsets);
  const server = new McpServer(
    {
      name: 'wiro-mcp-server',
      version,
    },
    {
      instructions: options.instructions ?? SERVER_INSTRUCTIONS,
      maxToolInputElements: options.maxToolInputElements ?? 10_000,
    },
  );

  // registerTools also makes the server list its tools as JSON Schema 2020-12.
  registerTools(server, client, { toolsets, wrapTool: options.wrapTool });
  registerPrompts(server, toolsets);

  return server;
}
