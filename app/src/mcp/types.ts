/**
 * types.ts — shared types for the LeadJin MCP tool surface (L3.2, LJ-044).
 *
 * The surface is JSON-RPC 2.0 over HTTP (Streamable HTTP, one stateless
 * request per call: no session id, no server-side stream). A caller
 * authenticates with a MCP credential bound to one user and one client
 * workspace; every tool result is scoped to that workspace.
 */

import type Database from 'better-sqlite3';
import type { JsonSchema } from './schema.js';

export type JsonRpcId = string | number;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: unknown;
  error?: JsonRpcError;
}

/** A JSON-RPC request as received on the wire. Notifications carry no id. */
export interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: JsonRpcId | null;
  method?: unknown;
  params?: unknown;
}

export interface ToolCallParams {
  name: string;
  arguments?: Record<string, unknown>;
}

export interface ToolContent {
  type: 'text';
  text: string;
}

/** MCP tool result envelope. `structuredContent` mirrors the text payload. */
export interface ToolResult {
  content: ToolContent[];
  structuredContent?: unknown;
  isError?: boolean;
}

export interface McpServerInfo {
  name: string;
  version: string;
}

export interface ResolvedScope {
  credentialId: number;
  userId: number;
  workspaceId: number;
  workspaceSlug: string;
  label: string;
}

export interface ToolContext {
  db: Database.Database;
  scope: ResolvedScope;
  args: Record<string, unknown>;
}

export type ToolHandler = (ctx: ToolContext) => unknown | Promise<unknown>;

/** A declarative tool: the published contract and the callable implementation. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  handler: ToolHandler;
}

/** A tool-level failure: the request was well-formed but the call cannot succeed. */
export class ToolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}