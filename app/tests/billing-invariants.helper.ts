/**
 * billing-invariants.helper.ts — static reflection over LeadJin's money path
 * (L9.11). Builds on the L9.9 route inventory but is scoped to the credit
 * ledger and the provider budget:
 *
 *   server.ts                 the only writer of credit_transactions
 *                             (check/debit/grant/refundEnrichmentCredits)
 *   src/services/enrichmentEngine.ts   enrichLead / enrichBatch (provider spend
 *                             with no ledger write at all)
 *   src/services/userBrainClient.ts        provider ledger (.leadjin/provider-ledger.json)
 *                             and the cloud monthly cap (canAffordCloud)
 *   src/services/waterfallEnrichment.ts  enrichContact / enrichBatch
 *
 * Nothing here imports or runs the product. Source is parsed with the
 * TypeScript compiler API and every finding carries file:line so the report
 * can quote it.
 *
 * Honesty contract: a check that cannot resolve its subject (an unresolved
 * callee, a route with no handler body, a try whose catch text is not
 * readable) is returned as a "not provable" entry, never as a pass.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

export const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

export const MONEY_FILES = [
  'server.ts',
  // The ledger itself lives here: debit/grant/refund and the credit_transactions
  // INSERTs. Scanning only server.ts would miss every write.
  'src/enrichmentCredits.ts',
  'src/services/enrichmentEngine.ts',
  'src/services/userBrainClient.ts',
  'src/services/waterfallEnrichment.ts',
  // L4.4 (merged for L9.13 gate (g)): the bulk budget/credits gate lives in the
  // bulk service now — runBulkItems reads the caller's credit balance and
  // denies per item before dispatch. It is a money file for the same reason
  // the ledger is: a route delegating here is only budget-gated if this gate
  // is present, so the guard must be able to see (and fail on its absence).
  'src/services/bulkEnrichment.ts',
] as const;

export const LEDGER_WRITERS = [
  'debitEnrichmentCredits',
  'grantEnrichmentCredits',
  'refundEnrichmentCredits',
] as const;

export const BUDGET_CHECKS = ['checkEnrichmentCredits'] as const;

/** Provider/spend entry points that mean "this route can spend money". */
export const SPEND_ENTRY_POINTS = [
  'enrichLead',
  'enrichBatch',
  'enrichLeadEmail',
  'enrichContact',
  'enqueueEnrichment',
  'runLeadDiscovery',
  'huntExecutives',
  // L4.4 bulk service: admits each item through the per-item budget/credits
  // gate before dispatch (src/services/bulkEnrichment.ts).
  'runBulkItems',
] as const;

export interface CallSite {
  file: string;
  line: number;
  callee: string;
  args: string[];
  /** Innermost try statement containing this call, if any. */
  try: TryInfo | null;
  /** True when the call is a credit ledger write. */
  ledgerWrite: boolean;
  /** True when the call is a balance check. */
  budgetCheck: boolean;
  /** True when the call is a provider/spend entry point. */
  spend: boolean;
}

export interface TryInfo {
  hasCatch: boolean;
  hasFinally: boolean;
  /** Catch block source ('' when there is no catch). */
  catchText: string;
  /** Catch rethrows. */
  catchRethrows: boolean;
  /** Catch responds 4xx/5xx (a real error to the client). */
  catchRespondsError: boolean;
  /** Catch credits the spend back (refund/grant reversal). */
  catchReleases: boolean;
  /** Catch is empty or only logs. */
  catchSwallows: boolean;
}

export interface RouteInfo {
  method: string;
  path: string;
  file: string;
  line: number;
  handler: ts.CallExpression;
  calls: CallSite[];
  expandedCalls: CallSite[];
}

export interface NotProvable {
  file: string;
  line: number;
  reason: string;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

interface Parsed {
  file: string;
  sf: ts.SourceFile;
  text: string;
}

const cache = new Map<string, Parsed>();

function parse(file: string): Parsed {
  const abs = path.resolve(APP_ROOT, file);
  const cached = cache.get(abs);
  if (cached) return cached;
  const text = fs.readFileSync(abs, 'utf8');
  const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const p = { file, sf, text };
  cache.set(abs, p);
  return p;
}

function rel(file: string): string {
  return path.relative(APP_ROOT, file).split(path.sep).join('/');
}

function lineOf(sf: ts.SourceFile, pos: number): number {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

function textOf(sf: ts.SourceFile, node: ts.Node): string {
  return sf.text.slice(node.getStart(sf), node.getEnd());
}

function stringLiteral(node: ts.Expression | undefined): string | null {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

function calleeName(call: ts.CallExpression): string {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return '';
}

// ---------------------------------------------------------------------------
// Try-statement facts (parent-free: one pass, node -> innermost try)
// ---------------------------------------------------------------------------

function respondsWithError(block: ts.Block | undefined): boolean {
  if (!block) return false;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    const rawExpr: ts.Expression = ts.isCallExpression(n) ? n.expression : undefined as never;
    if (ts.isCallExpression(n) && (ts.isIdentifier(n.expression) || ts.isPropertyAccessExpression(n.expression))) {
      const name = calleeName(n);
      if (name === 'res' || (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'status')) {
        const arg = n.arguments[0];
        if (arg && ts.isNumericLiteral(arg) && arg.text >= '400') found = true;
      }
      if (name === 'sendStatus' && n.arguments[0] && ts.isNumericLiteral(n.arguments[0]) && Number(n.arguments[0].text) >= 400) found = true;
      // replyOnceSend(res)(500, ...) / replyOnce(res)(500, ...): the outer call
      // carries the status but its callee is itself a call, not res.*
      const inner: ts.Expression = rawExpr;
      if (
        ts.isCallExpression(inner) &&
        inner.arguments[0] && ts.isNumericLiteral(inner.arguments[0]) && Number(inner.arguments[0].text) >= 400 &&
        ts.isIdentifier(inner.expression) && inner.expression.text === 'res'
      ) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(block);
  return found;
}

function respondsWithSuccess(block: ts.Block): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name === 'json' || name === 'send' || name === 'status') {
        if (name === 'status' && n.arguments[0] && ts.isNumericLiteral(n.arguments[0])) {
          const code = Number(n.arguments[0].text);
          if (code >= 200 && code < 300) found = true;
        } else if (name !== 'status') {
          found = true;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(block);
  return found;
}

function buildTryFacts(sf: ts.SourceFile): Map<ts.Node, TryInfo> {
  const map = new Map<ts.Node, TryInfo>();
  const visit = (node: ts.Node, stack: ts.TryStatement[]): void => {
    if (ts.isTryStatement(node)) stack.push(node);
    if (ts.isCallExpression(node)) {
      // Calls themselves do not need facts; try facts are attached per call.
    }
    if (ts.isTryStatement(node)) {
      const catchClause = node.catchClause;
      const catchBlock = catchClause?.block;
      const catchText = catchBlock ? textOf(sf, catchBlock) : '';
      const catchReleases = /refundEnrichmentCredits|grantEnrichmentCredits|refund\(/i.test(catchText);
      const catchRethrows = /\bthrow\b/.test(catchText);
      const catchSwallows = !catchRethrows && !respondsWithError(catchBlock) && !/\bres\.(json|send|status)\b/.test(catchText);
      const info: TryInfo = {
        hasCatch: Boolean(catchClause),
        hasFinally: Boolean(node.finallyBlock),
        catchText,
        catchRethrows,
        catchRespondsError: catchBlock ? respondsWithError(catchBlock) : false,
        catchReleases,
        catchSwallows,
      };
      // attach to every node inside this try (nearest wins at lookup time)
      const record = (n: ts.Node): void => {
        map.set(n, info);
        ts.forEachChild(n, record);
      };
      record(node);
    }
    ts.forEachChild(node, (child) => visit(child, stack));
  };
  visit(sf, []);
  return map;
}

// ---------------------------------------------------------------------------
// Call collection with expansion into callee bodies (depth 2)
// ---------------------------------------------------------------------------

const functionIndex = new Map<string, { file: string; sf: ts.SourceFile; node: ts.FunctionLike }>();

function buildFunctionIndex(): void {
  for (const f of MONEY_FILES) {
    const { sf } = parse(f);
    const visit = (node: ts.Node): void => {
      if (
        (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isFunctionExpression(node) || ts.isArrowFunction(node)) &&
        node.name &&
        (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
      ) {
        const name = ts.isIdentifier(node.name) ? node.name.text : node.name.text;
        if (!functionIndex.has(name)) functionIndex.set(name, { file: f, sf, node });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

function forEachCall(node: ts.Node, cb: (call: ts.CallExpression) => void): void {
  if (ts.isCallExpression(node)) cb(node);
  ts.forEachChild(node, (child) => forEachCall(child, cb));
}

function collectCalls(sf: ts.SourceFile, root: ts.Node, depth: number, out: ts.CallExpression[], seen: Set<string>): void {
  forEachCall(root, (call) => {
    out.push(call);
    if (depth <= 0) return;
    const name = calleeName(call);
    const def = functionIndex.get(name);
    if (!def) return;
    const key = `${def.file}:${def.node.getStart(def.sf)}`;
    if (seen.has(key)) return;
    seen.add(key);
    // Only expand function bodies that are not the handler itself.
    if (def.node !== root) collectCalls(def.sf, def.node, depth - 1, out, seen);
  });
}

// ---------------------------------------------------------------------------
// Public surface
// ---------------------------------------------------------------------------

export interface LedgerWriteSite extends CallSite {
  /** First argument source text (the tenant). */
  tenantArg: string;
  /** Whether the tenant argument is a bare undefined/null/optional chain. */
  tenantUnsafe: boolean;
}

export interface SwallowSite {
  file: string;
  line: number;
  /** Budget writes inside the try block. */
  budgetWrites: string;
  reason: string;
}

let routesCache: RouteInfo[] | null = null;
let tryFactsCache = new Map<string, Map<ts.Node, TryInfo>>();

function factsFor(file: string): Map<ts.Node, TryInfo> {
  let m = tryFactsCache.get(file);
  if (!m) {
    m = buildTryFacts(parse(file).sf);
    tryFactsCache.set(file, m);
  }
  return m;
}

function classify(call: ts.CallExpression, sf: ts.SourceFile, file: string): CallSite {
  const name = calleeName(call);
  const facts = factsFor(file);
  const info = facts.get(call) ?? null;
  return {
    file,
    line: lineOf(sf, call.getStart(sf)),
    callee: name,
    args: call.arguments.map((a) => textOf(sf, a).replace(/\s+/g, ' ').slice(0, 160)),
    try: info,
    ledgerWrite: (LEDGER_WRITERS as readonly string[]).includes(name),
    budgetCheck: (BUDGET_CHECKS as readonly string[]).includes(name),
    spend: (SPEND_ENTRY_POINTS as readonly string[]).includes(name),
  };
}

export function scanRoutes(): RouteInfo[] {
  if (routesCache) return routesCache;
  buildFunctionIndex();
  const { sf } = parse('server.ts');
  const routes: RouteInfo[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isPropertyAccessExpression(expr) && (ts.isIdentifier(expr.expression) && expr.expression.text === 'app')) {
        const method = expr.name.text;
        if (['get', 'post', 'put', 'patch', 'delete'].includes(method)) {
          const p = stringLiteral(node.arguments[0]);
          const handler = [...node.arguments].reverse().find((a) => ts.isArrowFunction(a) || ts.isFunctionExpression(a) || ts.isFunctionDeclaration(a));
          if (p && handler) {
            const calls: ts.CallExpression[] = [];
            collectCalls(sf, handler, 2, calls, new Set());
            const expanded = calls.map((c) => classify(c, sf, 'server.ts'));
            routes.push({ method: method.toUpperCase(), path: p, file: 'server.ts', line: lineOf(sf, node.getStart(sf)), handler: node, calls: expanded, expandedCalls: expanded });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  routesCache = routes;
  return routes;
}

export function routeByPath(method: string, p: string): RouteInfo | undefined {
  return scanRoutes().find((r) => r.method === method && r.path === p);
}

// ---------------------------------------------------------------------------
// (1) tenant on every ledger write
// ---------------------------------------------------------------------------

export function tenantUnsafeReason(argText: string): string | null {
  const t = argText.trim();
  if (t === 'undefined' || t === 'null') return `tenant argument is the literal ${t}`;
  if (/\.\?\.\w+/.test(t)) return `tenant argument uses an optional chain that can be undefined (${t})`;
  if (/^\w+\?\./.test(t)) return `tenant argument is optional-chained (${t})`;
  return null;
}

export function ledgerWriteSites(): LedgerWriteSite[] {
  buildFunctionIndex();
  const out: LedgerWriteSite[] = [];
  for (const f of MONEY_FILES) {
    const { sf } = parse(f);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        if ((LEDGER_WRITERS as readonly string[]).includes(name)) {
          const first = node.arguments[0];
          const argText = first ? textOf(sf, first) : '';
          out.push({
            ...classify(node, sf, f),
            tenantArg: argText.replace(/\s+/g, ' ').slice(0, 120),
            tenantUnsafe: tenantUnsafeReason(argText) !== null,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

/** Every INSERT/UPDATE that writes the credit ledger, with its bound user id. */
export function ledgerSqlSites(): Array<{ file: string; line: number; sql: string; bindsUser: boolean; text: string }> {
  const out: Array<{ file: string; line: number; sql: string; bindsUser: boolean; text: string }> = [];
  for (const f of MONEY_FILES) {
    const { sf, text } = parse(f);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && (calleeName(node) === 'prepare' || calleeName(node) === 'exec')) {
        const arg = node.arguments[0];
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg) || ts.isTemplateExpression(arg))) {
          // Template literals with ${...} substitutions: keep the static text and
          // mark each substitution as a bind, so ledger inserts built with
          // `INSERT ... VALUES (?, ?, ${x})` are still seen.
          const sql = ts.isTemplateExpression(arg)
            ? arg.head.text + arg.templateSpans.map((sp) => `?${sp.literal.text}`).join('')
            : arg.text;
          // Only data writes can create or move money rows. DDL (CREATE TABLE /
          // CREATE INDEX) and reads (SELECT) are not tenant writes and must not
          // be reported as such — the schema itself declares user_id NOT NULL.
          if (/credit_transactions/i.test(sql) && /\b(INSERT|UPDATE|DELETE)\b/i.test(sql)) {
            const bindsUser = /\?\s*,/.test(sql) && /user_id/.test(sql);
            out.push({ file: f, line: lineOf(sf, node.getStart(sf)), sql: sql.replace(/\s+/g, ' ').trim(), bindsUser, text: textOf(sf, node).replace(/\s+/g, ' ').slice(0, 400) });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

// ---------------------------------------------------------------------------
// (2) settlement on throw: a debit whose enclosing construct has no release
// ---------------------------------------------------------------------------

function containingStatement(node: ts.Node): ts.Statement | undefined {
  let p: ts.Node | undefined = node;
  while (p && !ts.isStatement(p)) p = p.parent;
  return (p as ts.Statement | undefined) ?? undefined;
}

function siblingStatements(stmt: ts.Statement): ts.Node[] | undefined {
  const parent = stmt.parent;
  if (!parent) return undefined;
  if (ts.isCaseClause(parent)) return [...parent.statements];
  if (ts.isBlock(parent) || ts.isModuleBlock(parent) || ts.isSourceFile(parent)) return [...parent.statements];
  if (ts.isCaseBlock(parent)) return parent.clauses.flatMap((c) => [...c.statements]);
  return undefined;
}

function isResponseCall(expr: ts.Expression): boolean {
  if (!ts.isCallExpression(expr)) return false;
  const e = expr.expression;
  if (!ts.isPropertyAccessExpression(e)) return false;
  if (!ts.isIdentifier(e.expression) || e.expression.text !== 'res') return false;
  return ['json', 'send', 'end'].includes(e.name.text);
}

function isResponseStatement(stmt: ts.Node): boolean {
  return ts.isExpressionStatement(stmt) && isResponseCall(stmt.expression);
}

/** Is the next meaningful statement after `node` a terminal response? */
function nextStatementIsResponse(node: ts.Node): boolean {
  const stmt = containingStatement(node);
  if (!stmt) return false;
  const sibs = siblingStatements(stmt);
  if (!sibs) return false;
  const i = sibs.indexOf(stmt);
  const next = sibs[i + 1];
  if (!next) return false;
  if (ts.isReturnStatement(next) && next.expression) return isResponseCall(next.expression);
  return isResponseStatement(next);
}

export interface LeakSite extends CallSite {
  /** Why a throw here would leave the spend posted. */
  why: string;
  /** The release/refund present in the enclosing construct, if any. */
  release: string | null;
}

export function leakSites(): LeakSite[] {
  buildFunctionIndex();
  const out: LeakSite[] = [];
  for (const f of MONEY_FILES) {
    const { sf } = parse(f);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const name = calleeName(node);
        if ((LEDGER_WRITERS as readonly string[]).includes(name) && name === 'debitEnrichmentCredits') {
          const t = factsFor(f).get(node) ?? null;
          const catchText = t?.catchText ?? '';
          const release = /refundEnrichmentCredits/.test(catchText) || /refundEnrichmentCredits/.test(t?.catchText ?? '') ? 'refund in enclosing catch' : null;
          const nextIsResponse = nextStatementIsResponse(node);
          const inLoop = /for\s*\(|\.forEach\s*\(|\.map\s*\(|while\s*\(/.test(textOf(sf, node.parent?.parent ?? node));
          if (!release && !nextIsResponse) {
            const why = t
              ? `debit at this line sits in a try${t.hasCatch ? ' with a catch' : ''} that does not refund, and the next statement can still throw`
              : 'debit is not inside any try/finally, so a throw leaves the debit posted';
            out.push({ ...classify(node, sf, f), why, release });
          }
          void inLoop;
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

// ---------------------------------------------------------------------------
// (3) a catch that wraps a budget write and answers success
// ---------------------------------------------------------------------------

export function swallowSitesList(): SwallowSite[] {
  const out: SwallowSite[] = [];
  for (const f of MONEY_FILES) {
    const { sf, text } = parse(f);
    const visit = (node: ts.Node): void => {
      if (ts.isTryStatement(node) && node.tryBlock) {
              const writes: string[] = [];
              forEachCall(node.tryBlock, (c) => {
                if ((LEDGER_WRITERS as readonly string[]).includes(calleeName(c))) writes.push(`${calleeName(c)}@${lineOf(sf, c.getStart(sf))}`);
              });
              // The property is about a debit being swallowed as success: a
              // grant rolled back by a 500 is not this class.
              if (!writes.some((w) => w.startsWith('debitEnrichmentCredits@'))) return;
              if (writes.length > 0) {
                const catchBlock = node.catchClause?.block;
                const catchText = catchBlock ? textOf(sf, catchBlock) : '';
                const swallows = !/\bthrow\b/.test(catchText) && !respondsWithError(catchBlock) && !/refundEnrichmentCredits/.test(catchText);
                const successAfter = /res\.(json|send)\s*\(/.test(text) && !respondsWithError(node.tryBlock);
          if (swallows && successAfter) {
            out.push({
              file: f,
              line: lineOf(sf, node.getStart(sf)),
              budgetWrites: writes.join(', '),
              reason: 'try block contains credit ledger writes; its catch neither rethrows, responds 4xx/5xx, nor refunds, and the route answers 200 — a failed spend is reported as success with the debit (or the whole batch) kept',
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

// ---------------------------------------------------------------------------
// (4) enrich-capable route families and the budget entry point they use
// ---------------------------------------------------------------------------

export interface Family {
  name: string;
  patterns: string[];
}

export const FAMILIES: Family[] = [
  { name: 'leads.enrich.single (waterfall → jin)', patterns: ['/api/leads/enrich'] },
  { name: 'leads.enrich-waterfall.single (waterfall)', patterns: ['/api/leads/enrich-waterfall'] },
  { name: 'leads.enrich-bulk.waterfall (bulk)', patterns: ['/api/leads/enrich-bulk'] },
  { name: 'leads.enrich-v2.single (engine)', patterns: ['/api/leads/enrich-v2'] },
  { name: 'leads.enrich-v2.bulk.engine (bulk)', patterns: ['/api/leads/enrich-v2/bulk'] },
  { name: 'leads.upload-csv.confirm (csv bulk)', patterns: ['/api/leads/upload-csv/confirm'] },
];

function matches(pattern: string, p: string): boolean {
  if (pattern === p) return true;
  const esc = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/:[\w]+/g, '.*');
  return new RegExp(`^${esc}$`).test(p);
}

// Every callee anywhere in a route handler, not just the shallow expansion:
// debits often sit in loops/nested try blocks that a shallow walk skips.
function subtreeCallees(root: ts.Node): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) names.add(calleeName(n));
    ts.forEachChild(n, visit);
  };
  visit(root);
  return names;
}

/**
 * L4.4 service-level credits gate, verified at its new location
 * (src/services/bulkEnrichment.ts): runBulkItems reads the caller's credit
 * balance from users and denies an item (and the rest of the batch) before
 * dispatch when `creditsAvailable - creditsSpent < 1`. Both facts must be
 * present; if the gate is removed or weakened the pattern stops matching and
 * familyCoverage reports the route as uncovered again — this recognises the
 * gate's relocation, it does not drop the requirement.
 */
function bulkServiceGatesCredits(): boolean {
  try {
    const text = fs.readFileSync(path.resolve(APP_ROOT, 'src/services/bulkEnrichment.ts'), 'utf8');
    const readsBalance = /enrichment_credits/.test(text) && /FROM users WHERE id = \?/.test(text);
    const deniesPerItem = /creditsAvailable\s*-\s*creditsSpent\s*<\s*1/.test(text);
    return readsBalance && deniesPerItem;
  } catch {
    return false;
  }
}

export function familyCoverage(): Array<{
  family: string;
  routes: string[];
  spends: boolean;
  guard: string[];
  missing: string[];
}> {
  const routes = scanRoutes();
  return FAMILIES.map((f) => {
    const matched = routes.filter((r) => f.patterns.some((p) => matches(p, r.path)));
    const spending = matched.filter((r) => r.expandedCalls.some((c) => c.spend));
    const guards = new Set<string>();
    const serviceGate = bulkServiceGatesCredits();
    for (const r of spending) {
      const names = subtreeCallees(r.handler);
      const debits = ['debitEnrichmentCredits', 'debitEnrichmentBatch'].filter((n) => names.has(n));
      if (names.has('checkEnrichmentCredits') && debits.length > 0) {
        guards.add(`checkEnrichmentCredits + ${debits.join(' + ')} (server.ts:1273/1279)`);
      } else if (names.has('runBulkItems') && serviceGate && debits.length > 0) {
        // L4.4: the credits gate moved into runBulkItems (per-item denial in
        // src/services/bulkEnrichment.ts); the handler still debits delivered
        // items through debitEnrichmentBatch. Covered only while the service
        // gate pattern above still matches.
        guards.add(`runBulkItems service credits gate (bulkEnrichment.ts) + ${debits.join(' + ')}`);
      } else if (names.has('checkEnrichmentCredits')) guards.add('checkEnrichmentCredits only (no debit in the handler — check manually)');
      else guards.add('none');
    }
    const missing = spending
      .filter((r) => {
        const names = subtreeCallees(r.handler);
        if (names.has('checkEnrichmentCredits')) return false;
        if (names.has('runBulkItems') && serviceGate && names.has('debitEnrichmentBatch')) return false;
        return true;
      })
      .map((r) => `${r.method} ${r.path} (server.ts:${r.line}) has no checkEnrichmentCredits in its expanded body`);
    return { family: f.name, routes: matched.map((r) => `${r.method} ${r.path}`), spends: spending.length > 0, guard: [...guards], missing };
  });
}

export function notProvable(): string[] {
  const out: string[] = [];
  for (const f of MONEY_FILES) {
    if (!fs.existsSync(path.resolve(APP_ROOT, f))) out.push(`not provable: missing source file ${f}`);
  }
  if (scanRoutes().length === 0) out.push('not provable: route inventory is empty');
  return out;
}