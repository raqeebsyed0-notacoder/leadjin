import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const publicDir = resolve(appRoot, 'public');

const manifest = JSON.parse(readFileSync(resolve(publicDir, 'manifest.json'), 'utf8')) as {
  name: string;
  short_name: string;
  start_url: string;
  scope: string;
  display: string;
  background_color: string;
  theme_color: string;
  icons: Array<{ src: string; sizes: string; type: string; purpose: string }>;
};

/**
 * The dark theme block of src/index.css. The manifest must reuse these tokens
 * rather than invent colours, so the test reads them from the source of truth.
 */
const darkBlock = readFileSync(resolve(appRoot, 'src/index.css'), 'utf8')
  .split('.dark,')[1]
  ?.split('\n}')[0];

function darkToken(name: string): string {
  const match = new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`).exec(darkBlock ?? '');
  if (!match) throw new Error(`token ${name} not found in the dark theme block of src/index.css`);
  return match[1].toUpperCase();
}

describe('app manifest', () => {
  it('parses and carries the required install keys', () => {
    expect(manifest.name).toBeTruthy();
    expect(manifest.short_name).toBeTruthy();
    expect(manifest.short_name.length).toBeLessThanOrEqual(12);
    expect(manifest.start_url).toBe('/');
    expect(manifest.scope).toBe('/');
    expect(manifest.display).toBe('standalone');
  });

  it('uses the dark theme tokens from src/index.css', () => {
    expect(manifest.background_color.toLowerCase()).toBe(darkToken('--surface-base').toLowerCase());
    expect(manifest.theme_color.toLowerCase()).toBe(darkToken('--accent-default').toLowerCase());
    expect(manifest.background_color).not.toBe('#0a0a0a');
    expect(manifest.theme_color).not.toBe('#3182ce');
  });

  it('declares standard and maskable icons that exist on disk', () => {
    expect(manifest.icons.length).toBeGreaterThanOrEqual(3);

    const purposes = manifest.icons.map((icon) => icon.purpose);
    expect(purposes).toContain('maskable');
    expect(purposes).toContain('any');

    const pngSizes = manifest.icons
      .filter((icon) => icon.type === 'image/png')
      .map((icon) => icon.sizes);
    expect(pngSizes).toEqual(expect.arrayContaining(['192x192', '512x512']));

    for (const icon of manifest.icons) {
      expect(icon.src.startsWith('/')).toBe(true);
      expect(icon.sizes).toBeTruthy();
      expect(existsSync(resolve(publicDir, icon.src.slice(1)))).toBe(true);
    }
  });

  it('keeps start_url inside the declared scope', () => {
    const start = new URL(manifest.start_url, 'https://app.leadjin.test');
    const scope = new URL(manifest.scope, 'https://app.leadjin.test');
    expect(start.pathname.startsWith(scope.pathname)).toBe(true);
  });

  it('ships an offline fallback page the worker can precache', () => {
    const offline = readFileSync(resolve(publicDir, 'offline.html'), 'utf8');
    expect(offline).toContain('Offline');
    expect(offline).toContain('12141a'.toUpperCase());
  });
});