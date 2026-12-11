/**
 * appPaths resolution-order test (L0.4 / LJ-013).
 *
 * Proves: an explicit env override wins, the layout-derived default applies
 * otherwise, and no default names this host's directory. Pure functions — no
 * server, no database — but it runs in the project vitest suite so CI covers
 * it (`npx vitest run`), not just a bespoke runner.
 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  APP_ROOT,
  resolveDataDir,
  resolveHarnessConfigPath,
  resolveProductionDbPath,
  resolveProposalDir,
  resolveRuntimeDbPath,
  resolveTinyfishBin,
} from '../src/services/appPaths.js';

const ENV_KEYS = [
  'LEADJIN_DATA_DIR',
  'LEADJIN_PROD_DB_PATH',
  'DATABASE_PATH',
  'DB_PATH',
  'TINYFISH_BIN',
  'LEADJIN_PROPOSAL_DIR',
  'LEADJIN_HARNESS_CONFIG',
] as const;

const savedEnv = new Map<string, string>();
for (const key of ENV_KEYS) {
  const value = process.env[key];
  if (value !== undefined) savedEnv.set(key, value);
}

function clearEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Expected production path for a data dir: realpath of the link when it exists. */
function expectedProductionPath(dataDir: string): string {
  const link = path.join(dataDir, 'leadjin.db');
  try {
    return fs.realpathSync(link);
  } catch {
    return link;
  }
}

describe('appPaths resolution order', () => {
  it('defaults are derived from the module location, not the working directory', () => {
    clearEnv();
    const originalCwd = process.cwd();
    try {
      // Run from a directory that contains none of LeadJin's files: every
      // data/proposal path must still resolve next to the checkout.
      process.chdir(os.tmpdir());

      expect(resolveDataDir()).toBe(path.join(APP_ROOT, 'data'));
      expect(resolveProductionDbPath()).toBe(
        expectedProductionPath(path.join(APP_ROOT, 'data')),
      );
      expect(resolveProposalDir()).toBe(path.resolve(APP_ROOT, '..', 'proposals'));
      expect(resolveTinyfishBin()).toBe('tinyfish'); // resolved from PATH

      // The runtime DB keeps its historical cwd-relative default (server.ts
      // launches with cwd = app/, so this is the same file as before).
      expect(resolveRuntimeDbPath()).toBe(path.join(os.tmpdir(), 'leadjin.db'));
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('LEADJIN_PROD_DB_PATH wins over the data directory', () => {
    clearEnv();
    const dataDir = tempDir('leadjin-data-');
    const explicit = path.join(dataDir, 'explicit-prod.db');
    fs.writeFileSync(explicit, '');
    try {
      process.env.LEADJIN_DATA_DIR = dataDir;
      process.env.LEADJIN_PROD_DB_PATH = explicit;
      expect(resolveProductionDbPath()).toBe(explicit);
    } finally {
      clearEnv();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('LEADJIN_DATA_DIR relocates the data files and follows the repaired symlink', () => {
    clearEnv();
    const root = tempDir('leadjin-tree-');
    const dataDir = path.join(root, 'data');
    const realDb = path.join(root, 'orig', 'leadjin.db');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.dirname(realDb), { recursive: true });
    fs.writeFileSync(realDb, '');
    fs.symlinkSync(realDb, path.join(dataDir, 'leadjin.db'));
    try {
      process.env.LEADJIN_DATA_DIR = dataDir;
      expect(resolveDataDir()).toBe(dataDir);
      expect(resolveProductionDbPath()).toBe(fs.realpathSync(realDb));
      // runtime DB default is untouched by LEADJIN_DATA_DIR
      expect(resolveRuntimeDbPath()).toBe(path.resolve('./leadjin.db'));
    } finally {
      clearEnv();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('a broken data link resolves to the link itself, never a host fallback', () => {
    clearEnv();
    const dataDir = tempDir('leadjin-nolink-');
    try {
      process.env.LEADJIN_DATA_DIR = dataDir;
      expect(resolveProductionDbPath()).toBe(path.join(dataDir, 'leadjin.db'));
    } finally {
      clearEnv();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('DATABASE_PATH beats DB_PATH, and blank values fall back to the default', () => {
    clearEnv();
    try {
      process.env.DATABASE_PATH = 'custom/runtime.db';
      process.env.DB_PATH = 'ignored.db';
      expect(resolveRuntimeDbPath()).toBe(path.resolve('custom/runtime.db'));

      process.env.DATABASE_PATH = '   ';
      expect(resolveRuntimeDbPath()).toBe(path.resolve('ignored.db'));

      delete process.env.DATABASE_PATH;
      delete process.env.DB_PATH;
      expect(resolveRuntimeDbPath()).toBe(path.resolve('./leadjin.db'));
    } finally {
      clearEnv();
    }
  });

  it('TINYFISH_BIN and LEADJIN_PROPOSAL_DIR override their defaults', () => {
    clearEnv();
    const bin = tempDir('leadjin-bin-');
    const proposals = tempDir('leadjin-proposals-');
    try {
      process.env.TINYFISH_BIN = bin;
      process.env.LEADJIN_PROPOSAL_DIR = proposals;
      expect(resolveTinyfishBin()).toBe(bin);
      expect(resolveProposalDir()).toBe(proposals);
    } finally {
      clearEnv();
      fs.rmSync(bin, { recursive: true, force: true });
      fs.rmSync(proposals, { recursive: true, force: true });
    }
  });

  it('harness config: explicit override wins, otherwise the documented candidate order', () => {
    clearEnv();
    const root = tempDir('leadjin-cfg-');
    const explicit = path.join(root, 'custom-config.yaml');
    fs.writeFileSync(explicit, 'laya_decision:\n  enabled: false\n');
    try {
      process.env.LEADJIN_HARNESS_CONFIG = explicit;
      expect(resolveHarnessConfigPath()).toBe(explicit);

      // A missing override must fall through to the candidates, not be returned.
      process.env.LEADJIN_HARNESS_CONFIG = path.join(root, 'absent.yaml');
      const candidates = [
        path.resolve(APP_ROOT, '.hermes', 'config.yaml'),
        path.resolve(APP_ROOT, '..', '.hermes', 'config.yaml'),
        path.resolve(APP_ROOT, '..', '..', '.hermes', 'config.yaml'),
      ];
      const resolved = resolveHarnessConfigPath();
      expect(candidates).toContain(resolved);
      expect(resolved).not.toBe(path.join(root, 'absent.yaml'));
    } finally {
      clearEnv();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('appPaths.ts contains no hard-coded host path', () => {
    clearEnv();
    const source = fs.readFileSync(
      path.join(APP_ROOT, 'src', 'services', 'appPaths.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/['"`]\/(?:home|Users|tmp)\//);
  });
});