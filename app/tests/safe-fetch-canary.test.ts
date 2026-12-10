/**
 * safe-fetch-canary.test.ts — LJ-037 canary.
 *
 * A request to 127.0.0.1 and to the cloud metadata address 169.254.169.254 must
 * produce ZERO outbound connections and the named SafeFetchRefusal error. The
 * same file proves a legitimate public host still passes through, that a name
 * resolving to a blocked address is refused after DNS resolution, that a redirect
 * into metadata is refused per hop, and that the timeout is enforced.
 *
 * Runs without the app server: this is a pure unit test of the guard.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeFetch, SafeFetchRefusal } from '../src/services/safeFetch.js';

type FetchSpy = ReturnType<typeof vi.fn>;
type LookupFn = (host: string) => Promise<Array<{ address: string; family: number }>>;

let fetchSpy: FetchSpy;
let lookupSpy: LookupFn;

const PUBLIC_IP = '93.184.216.34';

beforeEach(() => {
  // Any attempt to leave the process through fetch is recorded and fails the test.
  fetchSpy = vi.fn(async (url: string, _init?: RequestInit) => {
    throw new Error('outbound fetch attempted');
  });
  vi.stubGlobal('fetch', fetchSpy);

  // Any DNS resolution is recorded; the default resolver must never be needed
  // for literal-IP targets.
  lookupSpy = vi.fn(async (_host: string): Promise<Array<{ address: string; family: number }>> => {
    throw new Error('DNS lookup attempted');
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function expectRefusal(promise: Promise<Response>, code: string): Promise<SafeFetchRefusal> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SafeFetchRefusal);
    expect((error as SafeFetchRefusal).code).toBe(code);
    return error as SafeFetchRefusal;
  }
  throw new Error(`expected SafeFetchRefusal(${code}), but the request succeeded`);
}

describe('LJ-037 outbound-fetch canary', () => {
  it('refuses 127.0.0.1 with a named error and zero outbound connections', async () => {
    const error = await expectRefusal(
      safeFetch('http://127.0.0.1/latest/meta-data/', {}, { lookup: lookupSpy }),
      'BLOCKED_ADDRESS',
    );

    expect(error.url).toBe('http://127.0.0.1/latest/meta-data/');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  it('refuses 169.254.169.254 (cloud metadata) with a named error and zero outbound connections', async () => {
    const error = await expectRefusal(
      safeFetch('http://169.254.169.254/latest/meta-data/iam/security-credentials/', {}, { lookup: lookupSpy }),
      'BLOCKED_ADDRESS',
    );

    expect(error.url).toBe('http://169.254.169.254/latest/meta-data/iam/security-credentials/');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  it('refuses the local hostname without resolving or connecting', async () => {
    await expectRefusal(safeFetch('http://localhost:11434/api/tags', {}, { lookup: lookupSpy }), 'BLOCKED_HOST');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(lookupSpy).not.toHaveBeenCalled();
  });

  it('refuses a name that resolves to loopback only after DNS resolution', async () => {
    const resolvingToLoopback = vi.fn(async (host: string) => {
      if (host !== 'rebind.test') throw new Error(`unexpected lookup for ${host}`);
      return [{ address: '127.0.0.1', family: 4 }];
    });

    await expectRefusal(
      safeFetch('http://rebind.test/steal', {}, { lookup: resolvingToLoopback }),
      'BLOCKED_ADDRESS',
    );
    expect(resolvingToLoopback).toHaveBeenCalledWith('rebind.test');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('still allows a legitimate public host and returns the response', async () => {
    const publicLookup = vi.fn(async () => [{ address: PUBLIC_IP, family: 4 }]);
    fetchSpy.mockResolvedValueOnce(new Response('ok', { status: 200 }));

    const response = await safeFetch('https://example.com/page', {}, { lookup: publicLookup });

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('ok');
    expect(publicLookup).toHaveBeenCalledWith('example.com');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0][0])).toBe('https://example.com/page');
  });

  it('refuses a redirect that points at cloud metadata, per hop', async () => {
    const publicLookup = vi.fn(async () => [{ address: PUBLIC_IP, family: 4 }]);
    fetchSpy.mockResolvedValueOnce(
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
    );

    await expectRefusal(
      safeFetch('https://example.com/redirect', {}, { lookup: publicLookup }),
      'BLOCKED_ADDRESS',
    );
    // Exactly one outbound attempt: the redirect hop was never fetched.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('enforces the timeout and reports it by name', async () => {
    const publicLookup = vi.fn(async () => [{ address: PUBLIC_IP, family: 4 }]);
    fetchSpy.mockImplementationOnce(
      (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    await expectRefusal(
      safeFetch('https://example.com/slow', {}, { timeoutMs: 50, lookup: publicLookup }),
      'TIMEOUT',
    );
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});