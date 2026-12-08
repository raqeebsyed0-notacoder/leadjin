/**
 * Test-only Ollama stub for the Jin grounding harness.
 *
 * The throwaway service is started with NODE_OPTIONS=--require this file, so
 * every call it makes to localhost:11434 is intercepted here instead of
 * reaching a real model. The exact request body is appended to
 * /tmp/jin-gd/capture.ndjson so a test can assert what the prompt contained,
 * and /tmp/jin-gd/mode.json controls the response (status + content).
 *
 * Not part of the application; loaded only by the throwaway server process.
 */
const fs = require('fs');
const path = require('path');

const DIR = '/tmp/jin-gd';
const CAPTURE = path.join(DIR, 'capture.ndjson');
const MODE = path.join(DIR, 'mode.json');

const DEFAULT_CONTENT = JSON.stringify({
  decision: 'proceed',
  confidence: 82,
  reasoning: 'stub grounded decision',
  recommendedAction: 'Schedule a discovery call',
  timing: 'this_week',
  priority: 'high',
});

const origFetch = globalThis.fetch;

globalThis.fetch = async (url, opts) => {
  const target = String(url);
  if (!target.includes(':11434')) return origFetch(url, opts);

  const body = opts && opts.body ? String(opts.body) : '';
  try {
    fs.appendFileSync(CAPTURE, JSON.stringify({ url: target, body }) + '\n');
  } catch { /* capture is best-effort */ }

  let mode = { status: 200, content: DEFAULT_CONTENT };
  try {
    mode = JSON.parse(fs.readFileSync(MODE, 'utf8'));
  } catch { /* use defaults */ }

  if (mode.status !== 200) {
    return new Response('stub model failure', {
      status: mode.status,
      headers: { 'content-type': 'text/plain' },
    });
  }
  return new Response(JSON.stringify({ message: { content: mode.content }, model: 'stub' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};