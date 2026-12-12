/**
 * helpers.ts — hermetic harness for the L3.2 MCP tests.
 *
 * Every test gets a fresh SQLite file copied from the repo fixture
 * (data/test-gate1.db), with the real tenant schema applied and the leads
 * table cleared. The runtime DB and any listening service are never touched.
 *
 * Data shape (deliberately small and named):
 *   user A / workspace a1: a1-acme, a1-beta
 *   user A / workspace a2: a2-gamma          (same user, different tenant)
 *   user B / workspace b1: b1-delta, b1-epsilon
 *   plus an integrity row: user A's lead in workspace b1 (must be invisible
 *   to both A1 and B1 credentials: tenant and owner must both match)
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import express from 'express';
import request from 'supertest';
import { createMcpApp } from '../../src/mcp/app.js';
import { ensureMcpSchema, issueCredential } from '../../src/mcp/credentials.js';
import { createWorkspace, ensureTenantSchema } from '../../src/services/tenantContext.js';

const FIXTURE = path.resolve(__dirname, '../../data/test-gate1.db');

export interface Harness {
  db: Database.Database;
  app: express.Express;
  users: { a: number; b: number };
  workspaces: { a1: number; a2: number; b1: number };
  leads: {
    a1Acme: string;
    a1Beta: string;
    a2Gamma: string;
    b1Delta: string;
    b1Epsilon: string;
    aInB1: string;
  };
  close: () => void;
}

export function createHarness(): Harness {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leadjin-mcp-'));
  const dbPath = path.join(dir, 'test.db');
  fs.copyFileSync(FIXTURE, dbPath);

  const db = new Database(dbPath);
  ensureTenantSchema(db);
  ensureMcpSchema(db);
  db.exec('DELETE FROM leads');

  const picked = db.prepare(
    'SELECT id FROM users ORDER BY id LIMIT 1 OFFSET 3',
  ).get() as { id: number } | undefined;
  const pickedB = db.prepare(
    'SELECT id FROM users ORDER BY id LIMIT 1 OFFSET 7',
  ).get() as { id: number } | undefined;
  if (!picked || !pickedB) throw new Error('fixture has too few users to build a tenant matrix');
  const userA = picked.id;
  const userB = pickedB.id;

  const wsA1 = createWorkspace(db, { slug: 'mcp-a1', name: 'A workspace 1', userId: userA });
  const wsA2 = createWorkspace(db, { slug: 'mcp-a2', name: 'A workspace 2', userId: userA });
  const wsB1 = createWorkspace(db, { slug: 'mcp-b1', name: 'B workspace 1', userId: userB });

  const insertLead = db.prepare(`
    INSERT INTO leads
      (lead_id, user_id, tenant_id, name, title, company, email, phone, website, industry, status, lead_score, created_at)
    VALUES
      (@lead_id, @user_id, @tenant_id, @name, @title, @company, @email, @phone, @website, @industry, @status, @lead_score, @created_at)
  `);

  const rows: Array<Record<string, unknown>> = [
    {
      lead_id: 'a1-acme',
      user_id: userA,
      tenant_id: wsA1.id,
      name: 'Amina Al-Harbi',
      title: 'Procurement Lead',
      company: 'Acme Trading',
      email: 'amina@acme.example',
      phone: '+966500000001',
      website: 'https://acme.example',
      industry: 'Trading',
      status: 'NEW',
      lead_score: 82,
      created_at: '2026-01-02 09:00:00',
    },
    {
      lead_id: 'a1-beta',
      user_id: userA,
      tenant_id: wsA1.id,
      name: 'Saud Bin Faisal',
      title: 'CFO',
      company: 'Beta Services',
      email: 'saud@beta.example',
      phone: '+966500000002',
      website: 'https://beta.example',
      industry: 'Services',
      status: 'CONTACTED',
      lead_score: 74,
      created_at: '2026-01-03 09:00:00',
    },
    {
      lead_id: 'a2-gamma',
      user_id: userA,
      tenant_id: wsA2.id,
      name: 'Noura Al-Qahtani',
      title: 'Operations Manager',
      company: 'Gamma Logistics',
      email: 'noura@gamma.example',
      phone: '+966500000003',
      website: 'https://gamma.example',
      industry: 'Logistics',
      status: 'NEW',
      lead_score: 66,
      created_at: '2026-01-04 09:00:00',
    },
    {
      lead_id: 'b1-delta',
      user_id: userB,
      tenant_id: wsB1.id,
      name: 'Khalid Al-Otaibi',
      title: 'CEO',
      company: 'Delta Manufacturing',
      email: 'khalid@delta.example',
      phone: '+966500000004',
      website: 'https://delta.example',
      industry: 'Manufacturing',
      status: 'NEW',
      lead_score: 91,
      created_at: '2026-01-05 09:00:00',
    },
    {
      lead_id: 'b1-epsilon',
      user_id: userB,
      tenant_id: wsB1.id,
      name: 'Laila Hamad',
      title: 'Procurement Director',
      company: 'Epsilon Foods',
      email: 'laila@epsilon.example',
      phone: '+966500000005',
      website: 'https://epsilon.example',
      industry: 'Food',
      status: 'CLOSED',
      lead_score: 55,
      created_at: '2026-01-06 09:00:00',
    },
    {
      // Integrity row: belongs to user A but lives in workspace B. It must
      // not be readable by either credential.
      lead_id: 'a1-in-b1',
      user_id: userA,
      tenant_id: wsB1.id,
      name: 'Mixed Ownership Row',
      title: 'Compliance',
      company: 'Mixed Holdings',
      email: 'mixed@mixed.example',
      phone: '+966500000006',
      website: 'https://mixed.example',
      industry: 'Compliance',
      status: 'NEW',
      lead_score: 40,
      created_at: '2026-01-07 09:00:00',
    },
  ];

  for (const row of rows) insertLead.run(row);

  const app = createMcpApp({ db });

  return {
    db,
    app,
    users: { a: userA, b: userB },
    workspaces: { a1: wsA1.id, a2: wsA2.id, b1: wsB1.id },
    leads: {
      a1Acme: 'a1-acme',
      a1Beta: 'a1-beta',
      a2Gamma: 'a2-gamma',
      b1Delta: 'b1-delta',
      b1Epsilon: 'b1-epsilon',
      aInB1: 'a1-in-b1',
    },
    close: () => {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface IssuedCredential {
  token: string;
  id: number;
  prefix: string;
  userId: number;
  workspaceId: number;
}

export function issueFor(
  db: Database.Database,
  userId: number,
  workspaceId: number,
  label = 'test credential',
): IssuedCredential {
  const { credential, token } = issueCredential(db, { userId, workspaceId, label });
  return { token, id: credential.id, prefix: credential.token_prefix, userId, workspaceId };
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export function mcpCall(
  app: express.Express,
  token: string | undefined,
  method: string,
  params?: unknown,
  id: string | number = 1,
): Promise<{ status: number; body: any; text: string; headers: Record<string, string | undefined> }> {
  let req = request(app).post('/api/mcp').set('content-type', 'application/json');
  if (token) req = req.set('authorization', `Bearer ${token}`);
  return req.send({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }).then((res) => ({
    status: res.status,
    body: res.body,
    text: res.text,
    headers: res.headers as Record<string, string | undefined>,
  }));
}

/** Send an arbitrary JSON-RPC payload (for negative protocol cases). */
export function sendRaw(
  app: express.Express,
  token: string | undefined,
  payload: Record<string, unknown>,
): Promise<{ status: number; body: any }> {
  let req = request(app).post('/api/mcp').set('content-type', 'application/json');
  if (token) req = req.set('authorization', `Bearer ${token}`);
  return req.send(payload).then((res) => ({ status: res.status, body: res.body }));
}

/** Send a notification: no id, so the server must not answer (204). */
export function mcpNotify(
  app: express.Express,
  token: string | undefined,
  method: string,
  params?: unknown,
): Promise<{ status: number; body: any; text: string }> {
  let req = request(app).post('/api/mcp').set('content-type', 'application/json');
  if (token) req = req.set('authorization', `Bearer ${token}`);
  return req
    .send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
    .then((res) => ({ status: res.status, body: res.body, text: res.text }));
}

export function toolsList(app: express.Express, token: string) {
  return mcpCall(app, token, 'tools/list', {}, 1);
}

export function toolCall(
  app: express.Express,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
  id = 1,
) {
  return mcpCall(app, token, 'tools/call', { name, arguments: args }, id);
}

export function initialize(app: express.Express, token?: string, id = 0) {
  return mcpCall(
    app,
    token,
    'initialize',
    {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'contract-test', version: '1.0.0' },
    },
    id,
  );
}

export function isToolResult(body: any): boolean {
  return Boolean(body && body.result && Array.isArray(body.result.content));
}

export function errorOf(body: any): { code: number; message: string; data?: unknown } | undefined {
  return body?.error;
}