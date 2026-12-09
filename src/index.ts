#!/usr/bin/env node

import { createRequire } from 'node:module';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WiroClient } from './client.js';
import { createMcpServer } from './server.js';
import { parseToolsets } from './tools/index.js';

const require = createRequire(import.meta.url);
const { version } = require('../package.json') as { version: string };

const apiKey = process.env['WIRO_API_KEY'];
const apiSecret = process.env['WIRO_API_SECRET'];
const baseUrl = process.env['WIRO_API_BASE_URL'];
const toolsets = readToolsets(process.env['WIRO_TOOLSETS']);

// A WIRO_TOOLSETS with a name this server does not know stops it before any tool loads:
// skipping the name could load groups the list meant to leave out.
function readToolsets(value: string | undefined) {
  try {
    return parseToolsets(value);
  } catch (error) {
    console.error(
      `Error: ${(error as Error).message}\n\n` +
      'The server did not start. Fix WIRO_TOOLSETS in your MCP server config, or leave it out to load every group.',
    );
    process.exit(1);
  }
}

if (!apiKey) {
  console.error(
    'Error: WIRO_API_KEY environment variable is required.\n\n' +
    'Set it in your MCP server config:\n\n' +
    '  "env": {\n' +
    '    "WIRO_API_KEY": "your-api-key",\n' +
    '    "WIRO_API_SECRET": "your-api-secret"\n' +
    '  }\n\n' +
    'Get your API keys at https://wiro.ai/panel/project/new\n\n' +
    'WIRO_API_SECRET is optional (required for signature auth, not needed for API Key Only auth).',
  );
  process.exit(1);
}

const client = new WiroClient(apiKey, apiSecret, baseUrl, {
  // Names this server to Wiro, so the runs of an install people run themselves count on the mcp surface.
  // Only this command sends it: a program that builds its own WiroClient, the hosted server included, names
  // itself or sends nothing.
  requestHeaders: () => ({ 'x-wiro-client': `wiro-mcp/${version}` }),
  missingSecretHint: 'This project uses signature-based auth. '
    + 'Set WIRO_API_SECRET to the project\'s API secret in your MCP server config.',
});
const server = createMcpServer(client, { toolsets });
const transport = new StdioServerTransport();

// In a container the server is PID 1, which ignores SIGINT and SIGTERM unless
// it handles them, so `docker stop` would wait out its timeout.
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => process.exit(0));
}

await server.connect(transport);
console.error(`Wiro MCP server running on stdio (auth: ${client.authType}, tools: ${(toolsets ?? ['all']).join(', ')})`);
