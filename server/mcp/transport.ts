import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from '../config.ts';
import type { Db } from '../db.ts';
import type { HaClient } from '../ha/client.ts';
import type { McpPrincipal } from './credentials.ts';
import { HttpError, readJson } from '../http-util.ts';
import { createMcpServer } from './tools.ts';
export interface McpRequestDeps { db: Db; config: Config; ha: HaClient | null; principal: McpPrincipal; now?: () => Date; onBindingsChanged?: () => void }
export async function handleMcpRequest(req: IncomingMessage, res: ServerResponse, deps: McpRequestDeps): Promise<void> {
  const server = createMcpServer(deps);
  const transport = new NodeStreamableHTTPServerTransport({ sessionIdGenerator: undefined, maxRequestBodySize: 64 * 1024 });
  await server.connect(transport);
  try {
    const body = await readJson(req, 64 * 1024);
    // SECURITY: a JSON-RPC batch would run many tool calls for the price of one request in the rate limit.
    if (Array.isArray(body)) throw new HttpError(400, 'batch_not_supported');
    await transport.handleRequest(req, res, body);
  } finally { await transport.close().catch(() => {}); }
}
