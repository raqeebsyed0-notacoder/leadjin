/**
 * brain-slot.test.ts — Jin's brain is the CALLER's brain only (locked ideology).
 * No host/founder/env/gateway/ollama default: no caller settings means
 * model_not_configured and zero dispatch. Guided Nous (free Solar Mini 4.5,
 * then the user's own $20/mo Nous), user API key, or user-confirmed local
 * endpoint are the only routes. No network: fetch is stubbed.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { BrainSlotError, describeBrainSlot, resolveBrainSlot } from '../src/services/brainSlot.js';

afterEach(() => { vi.unstubAllGlobals(); });
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}
const completion = { choices: [{ message: { content: 'Jin says hello' } }] };
const MOCK_KEY = 'mock-user-key-do-not-echo';

describe('resolveBrainSlot (user brain only)', () => {
  it('no caller settings: unavailable model_not_configured, never a host default', async () => {
    for (const settings of [undefined, null, {}]) {
      const resolution = resolveBrainSlot(settings as any);
      expect(resolution.provider).toBe('unavailable');
      expect(resolution.reason).toContain('model_not_configured');
      expect(describeBrainSlot(resolution)).toMatchObject({ provider: 'unavailable', model: '', base_url: '' });
    }
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(resolveBrainSlot(null).slot.chat([{ role: 'user', content: 'hi' }]))
      .rejects.toMatchObject({ name: 'BrainSlotError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('host env / founder / gateway vars never select a brain', () => {
    const envShaped = resolveBrainSlot({
      LEADJIN_BRAIN_PROVIDER: 'gateway', LEADJIN_MODEL: 'host-model',
      LEADJIN_BYOK_BASE_URL: 'https://byok.example/v1', LEADJIN_BYOK_MODEL: 'my-model',
      LEADJIN_BYOK_API_KEY: MOCK_KEY, API_SERVER_KEY: MOCK_KEY,
    } as any);
    expect(envShaped.provider).toBe('unavailable');
    expect(envShaped.reason).toContain('env_brain_removed');
    expect(JSON.stringify(describeBrainSlot(envShaped))).not.toContain(MOCK_KEY);
    const gateway = resolveBrainSlot({ mode: 'byok', provider: 'gateway', apiKey: MOCK_KEY });
    expect(gateway.provider).toBe('unavailable');
    expect(gateway.reason).toContain('unsupported_provider');
  });

  it('guided Nous: user key routes to Nous free Solar Mini 4.5, payer is the user', () => {
    const resolution = resolveBrainSlot({ mode: 'byok', provider: 'nous', apiKey: MOCK_KEY });
    expect(resolution.provider).toBe('nous');
    expect(resolution.reason).toBeUndefined();
    expect(describeBrainSlot(resolution)).toEqual({
      provider: 'nous', model: 'upstage/solar-mini-4-5:free',
      base_url: 'https://inference-api.nousresearch.com/v1', payer: 'user',
    });
    expect(JSON.stringify(describeBrainSlot(resolution))).not.toContain(MOCK_KEY);
  });

  it('partial BYOK (no user key) is model_not_configured with no fallback', () => {
    const partial = resolveBrainSlot({ mode: 'byok', provider: 'openrouter' });
    expect(partial.provider).toBe('unavailable');
    expect(partial.reason).toContain('model_not_configured');
    expect(partial.reason).toContain('your own API key');
    const unknown = resolveBrainSlot({ mode: 'byok', provider: 'nowhere', apiKey: MOCK_KEY });
    expect(unknown.provider).toBe('unavailable');
    expect(unknown.reason).toContain('unsupported_provider');
  });

  it('local mode needs the user-confirmed endpoint and model; unconfirmed loopback is refused', () => {
    const unconfirmed = resolveBrainSlot({ mode: 'local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'user-model' });
    expect(unconfirmed.provider).toBe('unavailable');
    expect(unconfirmed.reason).toContain('user_endpoint_not_confirmed');
    const noEndpoint = resolveBrainSlot({ mode: 'local', provider: 'ollama', model: 'user-model' });
    expect(noEndpoint.provider).toBe('unavailable');
    expect(noEndpoint.reason).toContain('host Ollama is never used');
    const confirmed = resolveBrainSlot({ mode: 'local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'user-model', confirmedUserEndpoint: true });
    expect(confirmed.provider).toBe('ollama');
    expect(describeBrainSlot(confirmed)).toEqual({ provider: 'ollama', model: 'user-model', base_url: 'http://127.0.0.1:11434/v1', payer: 'user' });
  });
});

describe('brain slot chat adapter', () => {
  it('calls the user endpoint /chat/completions with a timeout and returns content', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(completion));
    vi.stubGlobal('fetch', fetchMock);
    const { slot } = resolveBrainSlot({ mode: 'local', provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'user-model', confirmedUserEndpoint: true });
    await expect(slot.chat([{ role: 'user', content: 'hello' }])).resolves.toBe('Jin says hello');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:11434/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.signal).toBeDefined();
    const body = JSON.parse(String(init.body)) as { model: string; messages: unknown[] };
    expect(body.model).toBe('user-model');
    expect(body.messages).toHaveLength(1);
    expect(JSON.stringify(init.headers)).not.toContain('Authorization');
  });

  it('raises typed errors for HTTP failure, empty completion and empty input', async () => {
    const prefs = { mode: 'byok', provider: 'nous', apiKey: MOCK_KEY } as const;
    const failing = resolveBrainSlot(prefs, { fetchImpl: (async () => jsonResponse({ error: 'nope' }, 503)) as typeof fetch }).slot;
    await expect(failing.chat([{ role: 'user', content: 'hi' }])).rejects.toBeInstanceOf(BrainSlotError);
    await expect(failing.chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({ reason: 'http_503', status: 503, provider: 'nous' });
    const empty = resolveBrainSlot(prefs, { fetchImpl: (async () => jsonResponse({ choices: [] })) as typeof fetch }).slot;
    await expect(empty.chat([{ role: 'user', content: 'hi' }])).rejects.toMatchObject({ reason: 'empty_completion' });
    await expect(empty.chat([])).rejects.toMatchObject({ reason: 'empty_messages' });
  });

  it('sends the user BYOK key only as a header, never in the description', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(completion));
    vi.stubGlobal('fetch', fetchMock);
    const resolution = resolveBrainSlot({ mode: 'byok', provider: 'custom', baseUrl: 'https://byok.example/v1', model: 'my-model', apiKey: MOCK_KEY });
    await resolution.slot.chat([{ role: 'user', content: 'hi' }]);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://byok.example/v1/chat/completions');
    expect(JSON.stringify(init.headers)).toContain(MOCK_KEY);
    expect(JSON.stringify(describeBrainSlot(resolution))).not.toContain(MOCK_KEY);
    expect(describeBrainSlot(resolution).payer).toBe('user');
  });
});
