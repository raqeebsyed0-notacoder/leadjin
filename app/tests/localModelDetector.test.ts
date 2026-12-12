/**
 * localModelDetector.test.ts — unit tests for the local engine detector.
 *
 * No real engine is started and nothing listens on a public port. Probes use
 * an injectable fetch; one test uses loopback stub sockets on 127.0.0.1 with
 * ephemeral ports (closed in `finally`).
 */
import { createServer } from 'node:http';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';

import {
  detectLocalEngines,
  getDetectedEngines,
  isEngineDetected,
  type DetectorConfig,
} from '../src/services/localModelDetector';

const BASE_CONFIG: DetectorConfig = {
  ollamaPort: 11434,
  lmstudioPort: 1234,
  llamacppPort: 8080,
  hermesEndpoint: 'http://127.0.0.1:8642',
  probeTimeoutMs: 500,
  budgetMs: 2000,
};

type FetchHandler = (url: string) => Response | Promise<Response>;

interface MockFetch {
  fetch: typeof fetch;
  calls: string[];
}

function mockFetch(handlers: Record<string, FetchHandler>): MockFetch {
  const calls: string[] = [];
  const impl = (async (input: RequestInfo | URL, _init?: RequestInit) => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    calls.push(url);
    const handler = handlers[url];
    if (!handler) return new Response('not found', { status: 404 });
    return handler(url);
  }) as typeof fetch & { calls: string[] };

  impl.calls = calls;
  return { fetch: impl, calls };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fetch that never resolves until the caller aborts it (like a hung socket). */
function hangingFetch(): typeof fetch {
  return ((_input: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error('missing abort signal'));
        return;
      }
      if (signal.aborted) {
        reject(new DOMException('Aborted', 'AbortError'));
        return;
      }
      signal.addEventListener(
        'abort',
        () => reject(new DOMException('Aborted', 'AbortError')),
        { once: true },
      );
    })) as typeof fetch;
}

/** A fetch that rejects like ECONNREFUSED (nothing listening). */
function refusingFetch(): typeof fetch {
  return (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
}

async function startStub(
  respond: (reqUrl: string | undefined, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void>; listening: () => boolean }> {
  const server = createServer((req, res) => respond(req.url ?? undefined, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo | null;
  return {
    port: address?.port ?? 0,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    listening: () => server.listening,
  };
}

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('detectLocalEngines', () => {
  it('detects all four engines and lists the models they report', async () => {
    const { fetch: fetchImpl, calls } = mockFetch({
      'http://127.0.0.1:11434/api/tags': () =>
        jsonResponse({ models: [{ name: 'gemma4:e4b' }, { model: 'llama3:8b' }] }),
      'http://127.0.0.1:1234/v1/models': () =>
        jsonResponse({ data: [{ id: 'lmstudio-model' }] }),
      'http://127.0.0.1:8080/v1/models': () =>
        jsonResponse({ data: [{ id: 'llamacpp-model' }] }),
      'http://127.0.0.1:8642/health': () => jsonResponse({ status: 'ok' }),
      'http://127.0.0.1:8642/v1/models': () =>
        jsonResponse({ data: [{ id: 'hermes-agent' }] }),
    });

    const result = await detectLocalEngines({ ...BASE_CONFIG, fetchImpl });

    expect(result.engines).toHaveLength(4);
    expect(result.detected).toHaveLength(4);
    expect(getDetectedEngines(result)).toHaveLength(4);
    expect(result.elapsedMs).toBeLessThan(result.budgetMs);

    const byEngine = new Map(result.engines.map((entry) => [entry.engine, entry]));

    expect(byEngine.get('ollama')?.models).toEqual(['gemma4:e4b', 'llama3:8b']);
    expect(byEngine.get('lmstudio')?.models).toEqual(['lmstudio-model']);
    expect(byEngine.get('llamacpp')?.models).toEqual(['llamacpp-model']);
    expect(byEngine.get('hermes')?.models).toEqual(['hermes-agent']);

    // Hermes is probed at the configured endpoint, not a guessed port.
    expect(byEngine.get('hermes')?.endpoint).toBe('http://127.0.0.1:8642');
    expect(calls).toContain('http://127.0.0.1:8642/health');
    expect(calls).toContain('http://127.0.0.1:8642/v1/models');
  });

  it('reports every engine as not detected when nothing is listening', async () => {
    const { fetch: fetchImpl } = mockFetch({});

    const result = await detectLocalEngines({ ...BASE_CONFIG, fetchImpl });

    expect(result.detected).toEqual([]);
    expect(result.engines).toHaveLength(4);
    for (const engine of result.engines) {
      expect(engine.detected).toBe(false);
      expect(engine.models).toEqual([]);
      expect(engine.reason).toBe('unreachable');
    }
    expect(isEngineDetected(result, 'ollama')).toBe(false);
    expect(isEngineDetected(result, 'hermes')).toBe(false);
  });

  it('applies a hard per-probe timeout and does not hang', async () => {
    const fetchImpl = hangingFetch();

    const started = Date.now();
    const result = await detectLocalEngines({
      ...BASE_CONFIG,
      fetchImpl,
      probeTimeoutMs: 150,
      budgetMs: 3000,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(result.elapsedMs).toBeLessThan(1000);
    expect(result.detected).toEqual([]);
    expect(result.engines.every((engine) => engine.reason === 'timeout')).toBe(
      true,
    );
  });

  it('enforces the total budget when probes outlive it', async () => {
    const fetchImpl = hangingFetch();

    const started = Date.now();
    const result = await detectLocalEngines({
      ...BASE_CONFIG,
      fetchImpl,
      probeTimeoutMs: 5000,
      budgetMs: 300,
    });
    const elapsed = Date.now() - started;

    expect(elapsed).toBeLessThan(1000);
    expect(result.elapsedMs).toBeLessThanOrEqual(400);
    expect(result.detected).toEqual([]);
    expect(
      result.engines.every((engine) => engine.reason === 'budget_exceeded'),
    ).toBe(true);
  });

  it('makes exactly one attempt per probe (no retries)', async () => {
    const { fetch: fetchImpl, calls } = mockFetch({
      'http://127.0.0.1:11434/api/tags': () => jsonResponse({ models: [] }, 500),
      'http://127.0.0.1:1234/v1/models': () => jsonResponse({ data: [] }, 500),
      'http://127.0.0.1:8080/v1/models': () => jsonResponse({ data: [] }, 500),
      'http://127.0.0.1:8642/health': () => jsonResponse({ status: 'ok' }, 500),
    });

    const result = await detectLocalEngines({ ...BASE_CONFIG, fetchImpl });

    expect(result.detected).toEqual([]);
    expect(calls).toHaveLength(4);
    expect(new Set(calls).size).toBe(4);
  });

  it('does not retry a timed-out probe', async () => {
    const calls: string[] = [];
    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === 'string' ? input : input.toString();
      calls.push(url);
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true },
        );
      });
    }) as typeof fetch;

    const result = await detectLocalEngines({
      ...BASE_CONFIG,
      fetchImpl,
      probeTimeoutMs: 100,
      budgetMs: 2000,
    });

    expect(result.detected).toEqual([]);
    // Ollama, LM Studio, llama.cpp and Hermes /health: one attempt each.
    expect(calls).toHaveLength(4);
    expect(new Set(calls).size).toBe(4);
  });

  it('does not assume a port for Hermes when no endpoint is configured', async () => {
    const { fetch: fetchImpl, calls } = mockFetch({});

    const result = await detectLocalEngines({
      ...BASE_CONFIG,
      hermesEndpoint: undefined,
      fetchImpl,
    });

    const hermes = result.engines.find((entry) => entry.engine === 'hermes');
    expect(hermes?.detected).toBe(false);
    expect(hermes?.reason).toBe('endpoint_not_configured');
    expect(hermes?.endpoint).toBe('');

    // No probe may target a guessed Hermes port.
    expect(calls.some((url) => url.includes('8642'))).toBe(false);
    expect(result.engines.filter((entry) => entry.engine !== 'hermes')).toHaveLength(
      3,
    );
  });

  it('reports malformed or wrong-shaped responses as not detected', async () => {
    const { fetch: fetchImpl } = mockFetch({
      'http://127.0.0.1:11434/api/tags': () => jsonResponse({ unexpected: true }),
      'http://127.0.0.1:1234/v1/models': () =>
        new Response('not json', { status: 200 }),
      'http://127.0.0.1:8080/v1/models': () => jsonResponse({ data: 'nope' }),
      'http://127.0.0.1:8642/health': () => jsonResponse({ status: 'down' }),
    });

    const result = await detectLocalEngines({ ...BASE_CONFIG, fetchImpl });

    expect(result.detected).toEqual([]);
    expect(result.engines.map((engine) => engine.reason)).toEqual([
      'invalid_response',
      'invalid_response',
      'invalid_response',
      'invalid_response',
    ]);
  });

  it('uses a total budget under three seconds by default', async () => {
    const { fetch: fetchImpl } = mockFetch({});

    const result = await detectLocalEngines({
      ollamaPort: 11434,
      lmstudioPort: 1234,
      llamacppPort: 8080,
      hermesEndpoint: 'http://127.0.0.1:8642',
      fetchImpl,
    });

    expect(result.budgetMs).toBe(2500);
    expect(result.budgetMs).toBeLessThan(3000);
    expect(result.elapsedMs).toBeLessThan(3000);
  });

  it('detects engines through loopback stub sockets and leaves no listener behind', async () => {
    const ollama = await startStub((_reqUrl, res) =>
      sendJson(res, { models: [{ name: 'stub-ollama' }] }),
    );
    const lmstudio = await startStub((_reqUrl, res) =>
      sendJson(res, { data: [{ id: 'stub-lmstudio' }] }),
    );
    const llamacpp = await startStub((_reqUrl, res) =>
      sendJson(res, { data: [{ id: 'stub-llamacpp' }] }),
    );
    const hermes = await startStub((reqUrl, res) => {
      if (reqUrl === '/health') {
        sendJson(res, { status: 'ok' });
        return;
      }
      sendJson(res, { data: [{ id: 'stub-hermes' }] });
    });

    try {
      const result = await detectLocalEngines({
        ollamaPort: ollama.port,
        lmstudioPort: lmstudio.port,
        llamacppPort: llamacpp.port,
        hermesEndpoint: `http://127.0.0.1:${hermes.port}`,
        probeTimeoutMs: 1000,
        budgetMs: 2500,
      });

      expect(result.detected.map((engine) => engine.engine).sort()).toEqual([
        'hermes',
        'llamacpp',
        'lmstudio',
        'ollama',
      ]);

      const models = Object.fromEntries(
        result.detected.map((engine) => [engine.engine, engine.models]),
      );
      expect(models.ollama).toEqual(['stub-ollama']);
      expect(models.lmstudio).toEqual(['stub-lmstudio']);
      expect(models.llamacpp).toEqual(['stub-llamacpp']);
      expect(models.hermes).toEqual(['stub-hermes']);
    } finally {
      await Promise.all([
        ollama.close(),
        lmstudio.close(),
        llamacpp.close(),
        hermes.close(),
      ]);
    }

    expect(ollama.listening()).toBe(false);
    expect(lmstudio.listening()).toBe(false);
    expect(llamacpp.listening()).toBe(false);
    expect(hermes.listening()).toBe(false);
  });
});