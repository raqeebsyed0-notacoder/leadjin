/**
 * jsonrpc.ts — the MCP protocol dispatcher (L3.2).
 *
 * Implements the subset of the Model Context Protocol this surface needs:
 * initialize, tools/list, tools/call, ping. Messages are JSON-RPC 2.0.
 *
 * Error split follows MCP conventions:
 *   - protocol-level problems (bad version, unknown method, malformed params,
 *     unknown tool) are JSON-RPC errors (-32600/-32601/-32602);
 *   - a tool that ran but cannot return data returns a result with
 *     isError: true, so a client sees a tool failure rather than a protocol error.
 *
 * Notifications (a message with no id) get no response, per JSON-RPC; the
 * router maps that to 204. There is no session state: each request is
 * independent, which is what lets revocation be a single row check rather
 * than a cached session.
 */

import { TOOL_BY_NAME, validateToolArgs } from './tools.js';
import type {
  JsonRpcResponse,
  McpServerInfo,
  ResolvedScope,
  ToolDefinition,
  ToolResult,
} from './types.js';
import type Database from 'better-sqlite3';
import { publicTools } from './tools.js';

export const PROTOCOL_VERSION = '2024-11-05';
export const DEFAULT_SERVER_INFO: McpServerInfo = { name: 'leadjin-mcp', version: '1.0.0' };

export interface DispatchContext {
  db: Database.Database;
  scope: ResolvedScope;
  serverInfo?: McpServerInfo;
}

const INVALID_REQUEST = -32600;
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;

function error(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } };
}

function textResult(text: string, structuredContent?: unknown, isError = false): ToolResult {
  return {
    content: [{ type: 'text', text }],
    ...(structuredContent === undefined ? {} : { structuredContent }),
    ...(isError ? { isError: true } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idOf(request: Record<string, unknown>): string | number | null {
  return typeof request.id === 'string' || typeof request.id === 'number' ? request.id : null;
}

/** Dispatch one parsed JSON-RPC message. Returns null for notifications (no reply). */
export function dispatch(ctx: DispatchContext, request: unknown): JsonRpcResponse | null {
  const serverInfo = ctx.serverInfo ?? DEFAULT_SERVER_INFO;

  if (!isRecord(request)) return error(null, INVALID_REQUEST, 'request must be a JSON object');
  if (request.jsonrpc !== '2.0') {
    return error(idOf(request), INVALID_REQUEST, "jsonrpc must be '2.0'");
  }

  const method = request.method;
  if (typeof method !== 'string') return error(idOf(request), INVALID_REQUEST, 'method must be a string');

  // Notifications carry no id and are never answered.
  if (request.id === undefined) return null;

  const id = idOf(request);

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo,
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: publicTools() } };
  }

  if (method === 'tools/call') {
    if (!isRecord(request.params)) return error(id, INVALID_PARAMS, 'params must be an object');

    const name = request.params.name;
    if (typeof name !== 'string') return error(id, INVALID_PARAMS, 'params.name must be a string');

    const tool: ToolDefinition | undefined = TOOL_BY_NAME.get(name);
    if (!tool) {
      return error(id, INVALID_PARAMS, `unknown tool: ${name}`, { code: 'tool_not_found' });
    }

    const rawArguments = request.params.arguments ?? {};
    const argsError = validateToolArgs(tool, rawArguments);
    if (argsError) {
      return error(id, INVALID_PARAMS, argsError, { code: 'invalid_arguments' });
    }

    try {
      const result = tool.handler({
        db: ctx.db,
        scope: ctx.scope,
        args: (rawArguments ?? {}) as Record<string, unknown>,
      }) as unknown;
      return {
        jsonrpc: '2.0',
        id,
        result: textResult(JSON.stringify(result, null, 2), result),
      };
    } catch (caught) {
      const toolError = caught as Error & { code?: string };
      const code = toolError?.code ?? 'internal_error';
      const message = toolError?.message ?? 'tool execution failed';
      return {
        jsonrpc: '2.0',
        id,
        result: textResult(`${code}: ${message}`, { isError: true, error: { code, message } }, true),
      };
    }
  }

  return error(id, METHOD_NOT_FOUND, `method not found: ${method}`);
}