/**
 * security-invariants.test.ts — standing guard (L9.9), not a fix.
 *
 * One-at-a-time audit findings this month (cross-tenant lead write, unscoped
 * privacy requests, unscoped crawl jobs, a test-mode founder bypass, an
 * unaudited admin CLI) all share one shape: a route or auth path that the
 * product's own route table could have indicted if anyone had asked it.
 * This suite asks, by static reflection over that route table and the
 * auth/mcp/admin modules (see security-invariants.helper.ts):
 *
 *  (1) every route under /api/admin/ is behind the admin gate;
 *  (2) every route whose handler touches a tenant-scoped table filters by
 *      the session user/workspace, or is allowlisted with a reason;
 *  (3) no secret-like variable is compared with ===/== (timing-safe
 *      comparison is the only acceptable form);
 *  (4) no NODE_ENV branch sits inside a founder/admin/permission predicate;
 *  (5) the allowlist has no stale entries (a stale allowlist is how a
 *      guard rots).
 *
 * Where reflection cannot prove a property the test fails saying
 * "not provable" instead of passing silently. Real violations found today
 * are recorded in KNOWN_VIOLATIONS below with file:line; the ratchet test
 * fails if that list grows (or if an entry goes stale, so the list cannot
 * silently rot either).
 *
 * Static only: no listening server, no live DB. Run standalone with
 *   npx vitest run --config vitest.security-invariants.config.ts
 * (the default vitest.config.ts global-setup boots a server on :3001, which
 * this suite deliberately does not need).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import {
  authModuleFiles,
  collectInventory,
  findNodeEnvPrivilegePredicates,
  findSecretComparisons,
  hasTenantFilter,
  isAdminGated,
  loadAllowlist,
  productSourceFiles,
  routeKey,
  tenantTablesTouched,
  APP_ROOT,
  type Inventory,
  type RouteRecord,
  type ScanHit,
} from './security-invariants.helper.js';

interface KnownViolation {
  check: 'adminGate' | 'tenantScope' | 'secretEquality' | 'nodeEnvPrivilege';
  /** Stable id: route key (+table) or file:line for source scans. */
  id: string;
  where: string;
  note: string;
}

/**
 * Real violations present on the day this guard landed. Each entry is deleted
 * when its violation is fixed — the ratchet fails on a stale entry, so the
 * list cannot rot. This list is empty: all three L9.9 findings were fixed on
 * transform/L9.10. The ratchet below still fails if any current violation
 * appears, because with an empty known set every current violation is "grown".
 */
const KNOWN_VIOLATIONS: KnownViolation[] = [];

interface LocatedViolation {
  check: KnownViolation['check'];
  id: string;
  where: string;
  detail: string;
}

let inventory: Inventory;
let routes: RouteRecord[];
let allowlist: ReturnType<typeof loadAllowlist>;
let secretHits: ScanHit[];
let nodeEnvHits: ScanHit[];
let tenantViolations: LocatedViolation[];
let adminViolations: LocatedViolation[];
let notProvable: string[];

function touchedTables(r: RouteRecord): string[] {
  return tenantTablesTouched(r.expandedText);
}

const allowlistKey = (route: string, table: string) => `${route}::${table}`;

beforeAll(() => {
  inventory = collectInventory();
  routes = inventory.routes;
  allowlist = loadAllowlist();
  secretHits = findSecretComparisons(authModuleFiles());
  nodeEnvHits = findNodeEnvPrivilegePredicates(productSourceFiles());

  notProvable = [];
  for (const e of inventory.parseErrors) notProvable.push(`not provable: parse error in ${e}`);
  for (const f of inventory.unmountedRouteFiles) {
    notProvable.push(
      `not provable: ${f} registers routes but server.ts never mounts it, so its gate/tenant properties cannot be reflected`,
    );
  }
  // Route registrations hiding in .tsx screens (client-side api.get calls are
  // fine; app./router. registrations are not — the inventory cannot see them).
  const tsxWithRoutes: string[] = [];
  const scanTsx = (dir: string): void => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = `${dir}/${e.name}`;
      if (e.isDirectory()) scanTsx(full);
      else if (e.name.endsWith('.tsx') && /\bapp\.(get|post|put|patch|delete)\s*\(/.test(fs.readFileSync(full, 'utf8'))) {
        tsxWithRoutes.push(full.slice(APP_ROOT.length + 1));
      }
    }
  };
  scanTsx(`${APP_ROOT}/src`);
  for (const f of tsxWithRoutes) {
    notProvable.push(`not provable: ${f} contains an app.* route registration the .ts inventory cannot reflect`);
  }

  const allowed = new Set(allowlist.map((a) => allowlistKey(a.route, a.table)));

  adminViolations = [];
  for (const r of routes) {
    if (r.path !== '/api/admin' && !r.path.startsWith('/api/admin/')) continue;
    if (r.unresolvedHandlers.length > 0) {
      notProvable.push(
        `not provable: admin route ${routeKey(r)} at ${r.file}:${r.line} handler identifier(s) ${r.unresolvedHandlers.join(', ')} have no definition to reflect`,
      );
      continue;
    }
    if (!isAdminGated(r, new Map())) {
      adminViolations.push({
        check: 'adminGate',
        id: `adminGate:${routeKey(r)}`,
        where: `${r.file}:${r.line}`,
        detail: `${routeKey(r)} is mounted under /api/admin/ without the admin gate (requireAdmin)`,
      });
    }
  }

  tenantViolations = [];
  for (const r of routes) {
    const tables = touchedTables(r);
    for (const table of tables) {
      if (allowed.has(allowlistKey(routeKey(r), table))) continue;
      if (!hasTenantFilter(r.expandedText)) {
        tenantViolations.push({
          check: 'tenantScope',
          id: `tenantScope:${routeKey(r)}:${table}`,
          where: `${r.file}:${r.line}`,
          detail: `${routeKey(r)} touches tenant table ${table} with no user/workspace filter evidence and no allowlist reason`,
        });
      }
    }
    // SQL handed to .prepare() as an identifier we could not resolve to a
    // literal: the tables touched are not provable for this route.
    if (tables.length > 0 && r.unresolvedSql.length > 0) {
      notProvable.push(
        `not provable: ${routeKey(r)} at ${r.file}:${r.line} passes unresolved SQL identifier(s) ${[...new Set(r.unresolvedSql)].join(', ')} to .prepare()`,
      );
    }
  }
});

function secretViolations(): LocatedViolation[] {
  return secretHits.map((h) => ({
    check: 'secretEquality' as const,
    id: `secretEquality:${h.file}:${h.line}`,
    where: `${h.file}:${h.line}`,
    detail: `secret-like variable compared with string equality at ${h.file}:${h.line}: ${h.snippet}`,
  }));
}

function nodeEnvViolations(): LocatedViolation[] {
  return nodeEnvHits.map((h) => ({
    check: 'nodeEnvPrivilege' as const,
    id: `nodeEnvPrivilege:${h.file}:${h.line}`,
    where: `${h.file}:${h.line}`,
    detail: `NODE_ENV inside a founder/admin/permission predicate at ${h.file}:${h.line}: ${h.snippet}`,
  }));
}

function allViolations(): LocatedViolation[] {
  return [...adminViolations, ...tenantViolations, ...secretViolations(), ...nodeEnvViolations()];
}

function unknownViolations(current: LocatedViolation[]): string[] {
  const known = new Set(KNOWN_VIOLATIONS.map((k) => k.id));
  return current.filter((v) => !known.has(v.id)).map((v) => `${v.detail} (${v.where})`);
}

describe('L9.9 security invariants (static reflection, no server, no DB)', () => {
  it('route inventory is provable: server.ts parses, every route file is mounted, no hidden .tsx registrations', () => {
    const problems = [
      ...inventory.parseErrors.map((e) => `not provable: parse error in ${e}`),
      ...inventory.unmountedRouteFiles.map(
        (f) => `not provable: ${f} registers routes but server.ts never mounts it`,
      ),
      ...notProvable.filter((p) => p.includes('parse error') || p.includes('never mounts') || p.includes('.tsx')),
    ];
    expect(routes.length, 'route inventory came back empty — reflection is broken, not the app').toBeGreaterThan(0);
    expect(problems).toEqual([]);
  });

  it('(1) every /api/admin/ route is behind the admin gate', () => {
    const adminRoutes = routes.filter((r) => r.path === '/api/admin' || r.path.startsWith('/api/admin/'));
    expect(adminRoutes.length).toBeGreaterThan(0);
    expect(unknownViolations(adminViolations)).toEqual([]);
    expect(notProvable.filter((p) => p.includes('admin route'))).toEqual([]);
  });

  it('(2) tenant-table handlers filter by session user/workspace or carry an allowlist reason', () => {
    expect(unknownViolations(tenantViolations)).toEqual([]);
  });

  it('(3) no secret-like variable is compared with ===/== in auth/mcp/admin modules', () => {
    const scope = authModuleFiles();
    expect(scope.some((f) => f.endsWith('server.ts'))).toBe(true);
    expect(scope.some((f) => f.includes(`${'src/mcp'}/`))).toBe(true);
    expect(unknownViolations(secretViolations())).toEqual([]);
  });

  it('(4) no NODE_ENV branch sits inside a founder/admin/permission predicate', () => {
    expect(unknownViolations(nodeEnvViolations())).toEqual([]);
  });

  it('(5) allowlist entries all still exist, name a touched table, and carry a reason', () => {
    const problems: string[] = [];
    const seen = new Set<string>();
    const byKey = new Map(routes.map((r) => [routeKey(r), r]));
    for (const entry of allowlist) {
      const key = allowlistKey(entry.route, entry.table);
      if (seen.has(key)) problems.push(`duplicate allowlist entry: ${entry.route} [${entry.table}]`);
      seen.add(key);
      if (!entry.reason || entry.reason.trim().length < 10) {
        problems.push(`allowlist entry without a real reason: ${entry.route} [${entry.table}]`);
      }
      const route = byKey.get(entry.route);
      if (!route) {
        problems.push(`stale allowlist entry: route no longer exists: ${entry.route} [${entry.table}]`);
        continue;
      }
      if (!touchedTables(route).includes(entry.table)) {
        problems.push(
          `stale allowlist entry: ${entry.route} no longer touches table ${entry.table} (touches: ${touchedTables(route).join(', ') || 'none'})`,
        );
      }
    }
    expect(problems).toEqual([]);
  });

  it('known-violations ratchet: the list has not grown and has no stale entries', () => {
    const current = allViolations();
    const knownIds = new Set(KNOWN_VIOLATIONS.map((k) => k.id));
    const currentIds = new Set(current.map((v) => v.id));
    const grown = current.filter((v) => !knownIds.has(v.id)).map((v) => `${v.id} at ${v.where}: ${v.detail}`);
    const stale = KNOWN_VIOLATIONS.filter((k) => !currentIds.has(k.id)).map(
      (k) => `${k.id} (${k.where}) recorded as "${k.note}" is no longer present — fix landed? delete the entry`,
    );
    expect(grown, 'KNOWN_VIOLATIONS grew — new violations must be fixed or explicitly recorded').toEqual([]);
    expect(stale, 'KNOWN_VIOLATIONS has stale entries — remove them so the list stays honest').toEqual([]);
  });

  it('KNOWN_VIOLATIONS is empty, and the ratchet stays armed for any future violation', () => {
    // The list is empty because every known violation was fixed, not because
    // the check was deleted: with zero known ids, any current violation is
    // "grown" and the ratchet test above fails. This assertion keeps the
    // empty state explicit so the list cannot be emptied by accident.
    expect(KNOWN_VIOLATIONS, 'KNOWN_VIOLATIONS must stay empty once fixed').toEqual([]);
    expect(unknownViolations(allViolations())).toEqual([]);
  });

  it('no not-provable gaps remain anywhere reflection was required', () => {
    // Route-level gaps (unresolved SQL / handlers) that no other test named.
    const routeLevel = notProvable.filter((p) => p.includes('unresolved SQL') || p.includes('handler identifier'));
    expect(routeLevel).toEqual([]);
  });

  it('summary counts (printed for the evidence report)', () => {
    const tenantTouching = routes.filter((r) => touchedTables(r).length > 0);
    const allowlistedRoutes = new Set(allowlist.map((a) => a.route));
    // eslint-disable-next-line no-console
    console.log(
      `[security-invariants] routesChecked=${routes.length} ` +
        `adminRoutes=${routes.filter((r) => r.path.startsWith('/api/admin')).length} ` +
        `tenantTouchingRoutes=${tenantTouching.length} ` +
        `allowlistEntries=${allowlist.length} allowlistedRoutes=${allowlistedRoutes.size} ` +
        `knownViolations=${KNOWN_VIOLATIONS.length} ` +
        `currentViolations=${allViolations().length} ` +
        `(admin=${adminViolations.length} tenant=${tenantViolations.length} ` +
        `secretEquality=${secretHits.length} nodeEnvPrivilege=${nodeEnvHits.length})`,
    );
    expect(routes.length).toBeGreaterThan(0);
  });

  it('KNOWN_VIOLATIONS is empty, and the ratchet stays armed for any future violation', () => {
    // The list is empty because every known violation was fixed, not because
    // the check was deleted: with zero known ids, any current violation is
    // "grown" and the ratchet test above fails. This assertion keeps the
    // empty state explicit so the list cannot be emptied by accident.
    expect(KNOWN_VIOLATIONS, 'KNOWN_VIOLATIONS must stay empty once fixed').toEqual([]);
    expect(unknownViolations(allViolations())).toEqual([]);
  });
});
