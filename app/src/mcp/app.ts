/**
 * app.ts — a minimal app carrying only the MCP router, for tests and for
 * embedding. In production server.ts mounts the same router on the real app.
 */

import express from "express";
import { createMcpRouter, type McpRouterDeps } from './router.js';

export function createMcpApp(deps: McpRouterDeps): express.Express {
  const app = express();
  app.use('/api/mcp', createMcpRouter(deps));
  app.use((_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });
  return app;
}