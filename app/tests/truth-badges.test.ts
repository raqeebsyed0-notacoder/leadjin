import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(__dirname, '..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');
describe('truth badges verifier REVISE', () => {
  it('Majlis and V2030 badges only when Jin serving', () => {
    const s = read('src/App.tsx');
    expect(s).toContain('majlisModeEnabled && jinStatusLive?.serving');
    expect(s).toContain('vision2030Enabled && jinStatusLive?.serving');
  });
  it('Harvest LIVE badge only while working, idle otherwise', () => {
    const s = read('src/components/JinWorkingPane.tsx');
    expect(s).toContain('idleBadge');
    expect(s).toMatch(/working\s*\n?\s*\? copy\.live/);
  });
  it('mobile nav has visible sign in button outside menu', () => {
    const s = read('src/landing/components/LandingNav.tsx');
    expect(s).toContain('md:hidden px-3 h-11');
  });
});
