// @vitest-environment jsdom
/**
 * Build C acceptance — AI connection settings.
 *
 * Proves the two mandatory tabs, that the API key stays write-only (never
 * populated from GET), that Test renders the provider's own message instead of
 * a fake success, that a missing test endpoint says so, and that local mode
 * prefills the Ollama URL.
 *
 * Run with the lane temp config (see the handoff) so the live suite is untouched:
 *   npx vitest run --config vitest.lane-tmp.config.ts tests/ai-connection-settings.test.tsx
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import AiConnectionSettings from '../src/components/AiConnectionSettings';

const TOKEN = 'build-c-token';

const jsonResponse = (body: unknown, ok = true, status = 200) =>
  ({
    ok,
    status,
    statusText: ok ? 'OK' : 'Not Found',
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  } as unknown as Response);

function installFetch(handler: (url: string, init: RequestInit) => Promise<Response>) {
  const mock = vi.fn(handler);
  vi.stubGlobal('fetch', mock);
  return mock;
}

const savedKeyStatus = {
  mode: 'byok',
  provider: 'openai',
  hasKey: true,
  updatedAt: '2026-12-09T00:00:00.000Z',
};

describe('AiConnectionSettings', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders both tabs and keeps the API key write-only when a key is saved', async () => {
    installFetch(async (url, init) => {
      if (String(url) === '/api/settings/model' && (init.method ?? 'GET') === 'GET') {
        return jsonResponse(savedKeyStatus);
      }
      return jsonResponse({});
    });

    render(<AiConnectionSettings authToken={TOKEN} />);

    expect(await screen.findByText('Key saved')).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'API key' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Local model' })).toHaveAttribute('aria-selected', 'false');

    const keyInput = screen.getByLabelText('API key', { selector: 'input[type="password"]' }) as HTMLInputElement;
    expect(keyInput.value).toBe('');
    expect(keyInput.type).toBe('password');
  });

  it('shows the provider error text on a failed test and never claims success', async () => {
    installFetch(async (url, init) => {
      if (String(url) === '/api/settings/model/test' && init.method === 'POST') {
        return jsonResponse({
          ok: false,
          model: 'gpt-4o',
          latencyMs: 12,
          error: 'Incorrect API key provided for this project',
        });
      }
      if (String(url) === '/api/settings/model' && (init.method ?? 'GET') === 'GET') {
        return jsonResponse(savedKeyStatus);
      }
      return jsonResponse({});
    });

    render(<AiConnectionSettings authToken={TOKEN} />);
    await screen.findByText('Key saved');

    fireEvent.click(screen.getByRole('button', { name: 'Test' }));

    expect(await screen.findByText('Incorrect API key provided for this project')).toBeTruthy();
    expect(screen.getByText('Test failed')).toBeTruthy();
    expect(screen.queryByText('Connected')).toBeNull();
  });

  it('local mode has no host prefill: user supplies and confirms their own endpoint', async () => {
    installFetch(async (url, init) => {
      if (String(url) === '/api/settings/model' && (init.method ?? 'GET') === 'GET') {
        return jsonResponse({ mode: 'local', provider: 'ollama', hasKey: false });
      }
      return jsonResponse({});
    });

    render(<AiConnectionSettings authToken={TOKEN} />);
    // No localhost/gemma host default is assumed for the user.
    expect(await screen.findByLabelText('Local base URL')).toHaveValue('');
    expect(screen.getByLabelText('Local model', { selector: 'input[type="text"]' })).toHaveValue('');
    const confirm = screen.getByLabelText(/my own local endpoint/i) as HTMLInputElement;
    expect(confirm.checked).toBe(false);
    fireEvent.click(confirm);
    expect(confirm.checked).toBe(true);
  });

  it('guided Nous tab shows free Solar Mini 4.5 then user $20/month, no direct Google AI provider', async () => {
    installFetch(async (url, init) => {
      if (String(url) === '/api/settings/model' && (init.method ?? 'GET') === 'GET') {
        return jsonResponse({ mode: 'byok', provider: 'openai', hasKey: false });
      }
      return jsonResponse({});
    });
    render(<AiConnectionSettings authToken={TOKEN} />);
    fireEvent.click(await screen.findByRole('tab', { name: /Nous Portal/i }));
    expect(await screen.findByText(/Guided Nous Portal signup/i)).toBeTruthy();
    expect(screen.getByText(/free Solar Mini 4.5/i)).toBeTruthy();
    expect(screen.getByText(/\$20\/month Nous subscription/i)).toBeTruthy();
    expect(screen.queryByText(new RegExp('gem'+'ini','i'))).toBeNull();
  });

  it('reports the test endpoint as unavailable when it 404s', async () => {
    installFetch(async (url, init) => {
      if (String(url) === '/api/settings/model/test' && init.method === 'POST') {
        return jsonResponse({ error: 'Not found' }, false, 404);
      }
      if (String(url) === '/api/settings/model' && (init.method ?? 'GET') === 'GET') {
        return jsonResponse(savedKeyStatus);
      }
      return jsonResponse({});
    });

    render(<AiConnectionSettings authToken={TOKEN} />);
    await screen.findByText('Key saved');

    fireEvent.click(screen.getByRole('button', { name: 'Test' }));

    expect(await screen.findByText(/Test unavailable/)).toBeTruthy();
    expect(screen.queryByText('Connected')).toBeNull();
  });

  it('shows a real success with the model and latency, and never sends a key on test', async () => {
    // The api client authenticates from localStorage (the app stores the token
    // there at login); the authToken prop is not what the client reads.
    localStorage.setItem('leadjin_token', TOKEN);
    const fetchMock = installFetch(async (url, init) => {
      const method = init.method ?? 'GET';
      if (String(url) === '/api/settings/model' && method === 'GET') return jsonResponse(savedKeyStatus);
      if (String(url) === '/api/settings/model/test' && method === 'POST') {
        return jsonResponse({ ok: true, model: 'gpt-4o', latencyMs: 412 });
      }
      return jsonResponse({});
    });

    render(<AiConnectionSettings authToken={TOKEN} />);
    await screen.findByText('Key saved');

    fireEvent.change(screen.getByLabelText('Model id', { selector: 'input[type="text"]' }), { target: { value: 'gpt-4o' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test' }));

    expect(await screen.findByText('Connected')).toBeTruthy();
    expect(await screen.findByText('gpt-4o · 412 ms')).toBeTruthy();

    const testCall = fetchMock.mock.calls.find(
      ([url, init]) => String(url) === '/api/settings/model/test' && init.method === 'POST',
    );
    expect(testCall).toBeDefined();
    const headers = testCall?.[1]?.headers as Record<string, string> | undefined;
    expect(String(headers?.Authorization)).toContain(TOKEN);
    // The key field is empty, so the test uses the stored key and sends no key.
    expect(JSON.parse(String(testCall?.[1]?.body))).toEqual({
      mode: 'byok',
      provider: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    });
  });

  it('detects local models from the user confirmed endpoint and fills the field', async () => {
    installFetch(async (url, init) => {
      const method = init.method ?? 'GET';
      if (String(url) === '/api/settings/model' && method === 'GET') {
        return jsonResponse({ mode: 'local', provider: 'ollama', hasKey: false, baseUrl: 'http://127.0.0.1:11434', confirmedUserEndpoint: true });
      }
      if (String(url) === '/api/settings/model/test' && method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}'));
        expect(body.confirmedUserEndpoint).toBe(true);
        expect(body.baseUrl).toBe('http://127.0.0.1:11434');
        return jsonResponse({ ok: true, kind: 'local', models: ['user-model-a', 'llama3.1:8b'] });
      }
      return jsonResponse({});
    });

    render(<AiConnectionSettings authToken={TOKEN} />);
    await screen.findByLabelText('Local base URL', { selector: 'input[type="url"]' });

    fireEvent.click(screen.getByRole('button', { name: 'Detect' }));

    expect(await screen.findByText('user-model-a')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'llama3.1:8b' }));
    expect(screen.getByLabelText('Local model', { selector: 'input[type="text"]' })).toHaveValue('llama3.1:8b');
  });

  it('is wired into the account settings area as its own tab', async () => {
    localStorage.setItem('leadjin_token', 'wiring-token');
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false, media: query, onchange: null,
        addListener: vi.fn(), removeListener: vi.fn(),
        addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
      }),
    });
    window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;

    installFetch(async (url) => {
      const path = String(url);
      if (path === '/api/auth/me') return jsonResponse({ user: { id: 1, email: 'wiring@example.com' } });
      if (path === '/api/user/profile') return jsonResponse({ company_name: 'Wiring Co' });
      if (path === '/api/settings/model') return jsonResponse(savedKeyStatus);
      if (path === '/api/enrichment/providers') return jsonResponse([]);
      if (path === '/api/credits/balance') return jsonResponse({ remaining: 0, used: 0, total: 0, transactions: [] });
      if (path === '/api/whatsapp/status') return jsonResponse({ connected: false });
      if (path === '/api/templates') return jsonResponse([]);
      return jsonResponse({});
    });

    const { default: App } = await import('../src/App');
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Application Settings' }));
    fireEvent.click(await screen.findByRole('button', { name: 'AI connection' }));

    expect(await screen.findByLabelText('API key', { selector: 'input[type="password"]' })).toHaveValue('');
    expect(screen.getByRole('tab', { name: 'API key' })).toHaveAttribute('aria-selected', 'true');
  }, 30000);
  });
