// @vitest-environment jsdom
/**
 * G9 acceptance — frontend navigation, one Jin control, dock wiring.
 *
 * Run (outside the repo, so vitest.config.ts include is untouched):
 *   cd /home/euphoria/euphoria-v2/work/leadjin/main-ci/app
 *   npx vitest run --config /tmp/g9vitest.config.ts
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import App from '../src/App';

const TOKEN = 'g9-test-token';

function reply(data: unknown, ok = true) {
  return Promise.resolve({
    ok,
    status: ok ? 200 : 404,
    statusText: ok ? 'OK' : 'Not Found',
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(JSON.stringify(data)),
  } as unknown as Response);
}

describe('G9 UI navigation and one Jin control', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('leadjin_token', TOKEN);
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1280 });
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }),
    });
    window.scrollTo = vi.fn() as unknown as typeof window.scrollTo;

    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/auth/me') return reply({ user: { id: 1, email: 'g9@example.com' } });
      if (url === '/api/user/profile') return reply({ company_name: 'G9 Test Co' });
      if (url === '/api/jin/chat') return reply({ reply: 'Jin says hello from the real endpoint' });
      if (url === '/api/autopilot/decisions') {
        return reply([{ id: 'd-1', decision: 'Approve weekly report', created_at: '2026-11-30T09:00:00Z' }]);
      }
      if (url.includes('/api/autopilot/runs')) return reply([]);
      if (url === '/api/outcomes/stats') return reply({ byOutcome: {}, meeting_rate: null, win_rate: null });
      return reply({});
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  it('mounts exactly one Jin launcher/chat', async () => {
    render(<App />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Ask Jin' }).length).toBe(1));
    expect(document.querySelectorAll('.jin-chat-host')).toHaveLength(0);
    // Decisions are read from GET /api/autopilot/decisions, not a hardcoded [].
    expect(await screen.findByText('Approve weekly report')).toBeTruthy();
  });

  it('switches to Advanced and back to Autopilot with the active aria-current', async () => {
    render(<App />);
    const autopilot = await screen.findByRole('button', { name: 'Autopilot' });
    const advanced = screen.getByRole('button', { name: 'Advanced' });
    const harvest = screen.getByRole('button', { name: 'Harvest' });

    expect(autopilot.getAttribute('aria-current')).toBe('page');
    expect(advanced.getAttribute('aria-current')).toBeNull();
    expect(harvest.getAttribute('aria-current')).toBeNull();

    fireEvent.click(advanced);
    await waitFor(() => expect(advanced.getAttribute('aria-current')).toBe('page'));
    expect(autopilot.getAttribute('aria-current')).toBeNull();
    expect(harvest.getAttribute('aria-current')).toBeNull();
    // Advanced renders the configuration screen, not the Harvest results view.
    expect(await screen.findByRole('heading', { name: 'Configure Profile' })).toBeTruthy();

    fireEvent.click(autopilot);
    await waitFor(() => expect(autopilot.getAttribute('aria-current')).toBe('page'));
    expect(advanced.getAttribute('aria-current')).toBeNull();
    expect(await screen.findByRole('heading', { name: 'Autopilot' })).toBeTruthy();
  });

  it('sends through POST /api/jin/chat with the token and renders the reply', async () => {
    render(<App />);
    const launcher = await screen.findByRole('button', { name: 'Ask Jin' });
    fireEvent.click(launcher);

    const input = await screen.findByLabelText('Type a message');
    fireEvent.change(input, { target: { value: 'Find Saudi leads' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(screen.getByText('Find Saudi leads')).toBeTruthy());
    expect(await screen.findByText('Jin says hello from the real endpoint')).toBeTruthy();

    const call = fetchMock.mock.calls.find((args) => String(args[0]) === '/api/jin/chat');
    expect(call).toBeDefined();
    expect(call?.[1]?.method).toBe('POST');
    expect(String(call?.[1]?.headers?.Authorization)).toContain(TOKEN);
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({ message: 'Find Saudi leads' });
    expect((screen.getByLabelText('Type a message') as HTMLInputElement).disabled).toBe(false);
  });

  it('degrades to named empty states when the endpoints have no rows', async () => {
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/auth/me') return reply({ user: { id: 1, email: 'g9@example.com' } });
      if (url === '/api/user/profile') return reply({ company_name: 'G9 Test Co' });
      if (url === '/api/autopilot/decisions') return reply([]);
      if (url.includes('/api/autopilot/runs')) return reply([]);
      if (url === '/api/outcomes/stats') return reply({}, false); // endpoint not mounted
      return reply({});
    });
    render(<App />);
    expect(await screen.findByText('No pending decisions')).toBeTruthy();
    expect(await screen.findByText('No outcome data yet.')).toBeTruthy();
    expect(await screen.findByText('No report yet today')).toBeTruthy();
    expect(screen.queryByText('Recorded outcomes')).toBeNull();
  });
});

describe('F02/F05/F07 regression checks', () => {
  it('exposes one Back-to-Autopilot control and names the Gmail entry', async () => {
    localStorage.clear();
    localStorage.setItem('leadjin_token', 'f02-token');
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
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url === '/api/auth/me'
        ? { user: { id: 1, email: 'f02@example.com' } }
        : url === '/api/user/profile'
          ? { company_name: 'F02 Test Co' }
          : {};
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => body,
        text: async () => JSON.stringify(body),
      } as unknown as Response;
    }));
    render(<App />);
    await waitFor(() => expect(document.querySelector('aside')).toBeTruthy());
    const home = document.querySelector('button[aria-label="Back to Autopilot"]');
    expect(home).toBeTruthy();
    const gmail = document.querySelector('aside button[aria-label="Open workspace and Gmail settings"]');
    expect(gmail).toBeTruthy();
  });
});
