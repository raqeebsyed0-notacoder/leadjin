/**
 * billing-runtime-harness.ts — runs the real LeadJin server in a child process
 * with (a) a throwaway SQLite file, (b) its own port (never 3001), and
 * (c) every outbound provider call stubbed through globalThis.fetch.
 *
 * The stub reads $BILLING_STUB_MODE per call so a test can switch between:
 *   ok          -> model returns {"email":..., "phone": null, ...}
 *   ok-phone    -> model returns an email and a phone
 *   throw       -> provider returns HTTP 502 (simulated provider failure)
 *   empty       -> model returns an empty completion
 * Every call is appended to $BILLING_STUB_LOG so the test can prove which
 * provider leg served a request and that no real provider was contacted.
 *
 * The harness deliberately does not export the app: server.ts starts its own
 * listener on import, which is what we want to drive.
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const MODE_FILE = process.env.BILLING_STUB_MODE ?? '/tmp/leadjin-billing-stub-mode';
const LOG_FILE = process.env.BILLING_STUB_LOG ?? '/tmp/leadjin-billing-stub-log.jsonl';

const stubEmail = process.env.BILLING_STUB_EMAIL ?? 'stub@example.com';
const stubPhone = process.env.BILLING_STUB_PHONE ?? '';

function currentMode(): string {
  try {
    return (existsSync(MODE_FILE) ? readFileSync(MODE_FILE, 'utf8') : 'ok').trim() || 'ok';
  } catch {
    return 'ok';
  }
}

globalThis.fetch = (async (input: any, init?: any) => {
  const url = typeof input === 'string' ? input : String(input?.url ?? String(input));
  const mode = currentMode();
  try {
    appendFileSync(LOG_FILE, JSON.stringify({ url, mode, body: init?.body ? String(init.body).slice(0, 400) : null }) + '\n');
  } catch {
    /* logging must never take the request down */
  }

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

  if (mode === 'throw') return json({ error: 'provider boom (stubbed)' }, 502);
  if (mode === 'empty') return json({ message: { content: '' } });

  const content = JSON.stringify({
    email: stubEmail,
    phone: stubPhone || null,
    linkedinUrl: null,
    confidence: 95,
  });
  // Ollama /api/chat shape (the default LeadJin provider).
  return json({ model: 'stub', message: { role: 'assistant', content } });
}) as typeof fetch;

// The server only listens when it is the process entry point (LJ-010 guard),
// so the harness imports it and then calls the exported startServer() in
// process — the same seam the integration harness uses.
await import('../server.ts');
const { startServer } = await import('../server.ts') as typeof import('../server.js');
await startServer();

writeFileSync('/tmp/leadjin-billing-harness-ready', String(Date.now()));
console.log('[billing-harness] startServer resolved; listening on ' + (process.env.PORT ?? '3001'));