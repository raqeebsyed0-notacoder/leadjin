import { describe, expect, it, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as vm from 'node:vm';

type Listener = (event: any) => void;

const swSource = readFileSync(
  resolve(fileURLToPath(new URL('../..', import.meta.url)), 'public/sw.js'),
  'utf8'
);

interface Harness {
  listeners: Record<string, Listener[]>;
  store: Map<string, any>;
  puts: Array<{ request: any; response: any }>;
  fetchMock: ReturnType<typeof vi.fn>;
  dispatchFetch: (request: any) => Promise<any>;
  seed: (url: string, body: string, contentType?: string) => void;
}

/**
 * Runs the real public/sw.js in a sandbox with a fake `self`, `caches` and
 * `fetch`, then dispatches synthetic fetch events. No browser, no server.
 */
function createHarness(): Harness {
  const listeners: Record<string, Listener[]> = {};
  const store = new Map<string, any>();
  const puts: Array<{ request: any; response: any }> = [];

  // Real Cache APIs resolve relative URLs against the worker's scope; the stub
  // must do the same so precache keys and request keys line up.
  const origin = 'https://app.leadjin.test';
  const keyOf = (input: any) => {
    const value = typeof input === 'string' ? input : input?.url;
    return value.startsWith('http') ? value : new URL(value, origin).href;
  };

  const cache = {
    match: vi.fn(async (request: any) => {
      const key = keyOf(request);
      return store.get(key);
    }),
    put: vi.fn(async (request: any, response: any) => {
      puts.push({ request, response });
      store.set(keyOf(request), response);
    }),
    add: vi.fn(async (request: any) => {
      store.set(
        keyOf(request),
        new Response('precached', {
          status: 200,
          headers: { 'content-type': 'text/html' }
        })
      );
    }),
    addAll: vi.fn(async () => undefined),
  };

  const caches = {
    open: vi.fn(async () => cache),
    match: vi.fn(async (request: any) => {
      const key = keyOf(request);
      return store.get(key);
    }),
    keys: vi.fn(async () => [...store.keys()]),
    delete: vi.fn(async () => true),
  };

  const fetchMock = vi.fn(async (request: any) => {
    const url = String(request?.url ?? '');
    if (url.endsWith('/offline.html')) {
      return new Response('<!doctype html><p>offline page</p>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      });
    }
    return new Response('network', {
      status: 200,
      headers: { 'content-type': 'text/html' }
    });
  });

  const sandbox: any = {
    self: {
      addEventListener: (type: string, listener: Listener) => {
        (listeners[type] ??= []).push(listener);
      },
      skipWaiting: vi.fn(),
      location: { origin: 'https://app.leadjin.test' }
    },
    caches,
    fetch: fetchMock,
    Response,
    Request,
    Headers,
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    console
  };

  vm.createContext(sandbox);
  vm.runInContext(swSource, sandbox);

  const dispatchFetch = async (request: any) => {
    const event = { request, respondWith: vi.fn() };
    listeners.fetch[0](event);
    // respondWith receives a promise; await it so tests see the resolved Response.
    if (event.respondWith.mock.calls.length > 0) {
      await event.respondWith.mock.calls[0][0];
    }
    return event;
  };

  const seed = (url: string, body: string, contentType = 'text/html') =>
    store.set(url, new Response(body, { status: 200, headers: { 'content-type': contentType } }));

  return { listeners, store, puts, fetchMock, dispatchFetch, seed };
}

const navigation = (pathname: string, method = 'GET') => ({
  url: `https://app.leadjin.test${pathname}`,
  method,
  mode: 'navigate',
  headers: new Headers()
});

const asset = (pathname: string, method = 'GET') => ({
  url: `https://app.leadjin.test${pathname}`,
  method,
  mode: 'no-cors',
  headers: new Headers()
});

describe('service worker fetch handler', () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness();
  });

  it('does not intercept or cache /api/ GET requests', async () => {
    const event = await harness.dispatchFetch(navigation('/api/leads'));

    expect(event.respondWith).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(harness.puts).toHaveLength(0);
    expect(harness.store.size).toBe(0);
  });

  it('does not intercept non-GET requests, including writes to /api/', async () => {
    const event = await harness.dispatchFetch(navigation('/api/leads', 'POST'));

    expect(event.respondWith).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
    expect(harness.puts).toHaveLength(0);
  });

  it('never stores an authenticated HTML navigation response', async () => {
    harness.fetchMock.mockResolvedValueOnce(
      new Response('<html>dashboad-user-data</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' }
      })
    );

    const event = await harness.dispatchFetch(navigation('/dashboard'));
    expect(event.respondWith).toHaveBeenCalledTimes(1);

    const response = await event.respondWith.mock.calls[0][0];
    expect(await response.text()).toContain('dashboad-user-data');
    expect(harness.puts).toHaveLength(0);
    expect([...harness.store.keys()]).not.toContain('https://app.leadjin.test/dashboard');
  });

  it('serves the offline page for an offline navigation and caches nothing', async () => {
    harness.fetchMock.mockRejectedValueOnce(new Error('offline'));
    harness.seed('https://app.leadjin.test/offline.html', '<!doctype html><p>offline page</p>');

    const event = await harness.dispatchFetch(navigation('/dashboard'));
    const response = await event.respondWith.mock.calls[0][0];

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('offline page');
    expect(harness.puts).toHaveLength(0);
    expect([...harness.store.keys()]).not.toContain('https://app.leadjin.test/dashboard');
  });

  it('serves the precached shell for an offline root navigation', async () => {
    harness.fetchMock.mockRejectedValueOnce(new Error('offline'));
    harness.seed('https://app.leadjin.test/', '<!doctype html><p>app shell</p>');

    const event = await harness.dispatchFetch(navigation('/'));
    const response = await event.respondWith.mock.calls[0][0];

    expect(await response.text()).toContain('app shell');
    expect(harness.puts).toHaveLength(0);
  });

  it('caches static assets on a miss and serves them from cache on the next hit', async () => {
    const url = 'https://app.leadjin.test/assets/index-abc123.js';

    harness.fetchMock.mockResolvedValueOnce(
      new Response('console.log("bundle")', {
        status: 200,
        headers: { 'content-type': 'text/javascript' }
      })
    );

    const first = await harness.dispatchFetch(asset('/assets/index-abc123.js'));
    const firstResponse = await first.respondWith.mock.calls[0][0];
    expect(await firstResponse.text()).toBe('console.log("bundle")');
    expect(harness.puts).toHaveLength(1);
    expect(harness.puts[0].request.url).toBe(url);

    const callsAfterFirst = harness.fetchMock.mock.calls.length;
    const second = await harness.dispatchFetch(asset('/assets/index-abc123.js'));
    const secondResponse = await second.respondWith.mock.calls[0][0];
    expect(await secondResponse.text()).toBe('console.log("bundle")');
    expect(harness.fetchMock.mock.calls.length).toBe(callsAfterFirst);
  });

  it('does not intercept cross-origin requests', async () => {
    const event = await harness.dispatchFetch({
      url: 'https://cdn.example.com/font.woff2',
      method: 'GET',
      mode: 'cors',
      headers: new Headers()
    });

    expect(event.respondWith).not.toHaveBeenCalled();
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  it('defines no API cache and precaches the offline page', () => {
    expect(swSource).not.toContain('API_CACHE');
    expect(swSource).toContain("const OFFLINE_URL = '/offline.html'");
  });
});