/**
 * security-invariants.helper.ts — static reflection over LeadJin's own route
 * table and auth/mcp/admin modules (L9.9).
 *
 * This helper never imports or runs the product: it parses source with the
 * TypeScript compiler API. It inventories every method route reachable from
 * `server.ts` (including routers mounted with app.use('/prefix', factory())
 * and mountX(app, ...) helpers), and expands each handler to the bodies of
 * the functions it calls (depth 2, same-repo index) so tenant-table SQL in
 * service helpers is visible to the checks.
 *
 * Honesty contract: anything this reflection cannot resolve (a route file
 * that server.ts never mounts, a `.prepare(identifier)` whose SQL text cannot
 * be found in the expanded handler, a handler identifier with no definition)
 * is reported as a problem prefixed "not provable" by the caller, never
 * silently treated as safe. The tenant-filter patterns below are a
 * documented heuristic (SQL tenant-column predicate, or a row-ownership
 * comparison against the session user); they are not a proof of runtime
 * behaviour.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'typescript';

export const APP_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

export const TENANT_TABLES = [
  'leads',
  'email_queue',
  'crawl_jobs',
  'privacy_requests',
  'client_workspaces',
  'leads_credentials',
] as const;

export interface RouteRecord {
  method: string;
  /** Full path after mount-prefix resolution, e.g. /api/jin/jobs/:jobId */
  path: string;
  /** Path as written at the registration site, e.g. /jobs/:jobId */
  rawPath: string;
  file: string; // relative to app root
  line: number;
  receiver: string;
  /** Source slice of each registration argument after the path. */
  handlerArgsText: string[];
  /** Handler text expanded with callee bodies (depth 2). */
  expandedText: string;
  /** SQL identifiers passed to .prepare() whose literal could not be resolved. */
  unresolvedSql: string[];
  /** Handler argument identifiers with no definition found anywhere. */
  unresolvedHandlers: string[];
}

export interface Inventory {
  routes: RouteRecord[];
  /** Route-bearing files that server.ts never mounts (not provable). */
  unmountedRouteFiles: string[];
  /** Files that failed to parse. */
  parseErrors: string[];
  scannedFiles: string[];
}

interface FunctionDef {
  name: string;
  file: string;
  text: string;
}

const METHOD_NAMES = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
const RECEIVERS = new Set(['app', 'router', 'server']);

function rel(file: string): string {
  return path.relative(APP_ROOT, file).split(path.sep).join('/');
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walkTsFiles(full, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
      out.push(full);
    }
  }
  return out;
}

interface ParsedFile {
  file: string;
  rel: string;
  source: ts.SourceFile;
  text: string;
}

function lineOf(source: ts.SourceFile, pos: number): number {
  return source.getLineAndCharacterOfPosition(pos).line + 1;
}

function stringLiteralValue(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/** Named/default imports of a file: local name -> resolved absolute file. */
function importMap(parsed: ParsedFile): Map<string, string> {
  const map = new Map<string, string>();
  for (const stmt of parsed.source.statements) {
    if (!ts.isImportDeclaration(stmt) || !stmt.moduleSpecifier) continue;
    const spec = stringLiteralValue(stmt.moduleSpecifier);
    if (!spec || !spec.startsWith('.')) continue;
    const base = path.resolve(path.dirname(parsed.file), spec.replace(/\.js$/, ''));
    const candidates = [`${base}.ts`, path.join(base, 'index.ts')];
    const resolved = candidates.find((c) => fs.existsSync(c));
    if (!resolved) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (clause.name) map.set(clause.name.text, resolved);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        map.set(clause.namedBindings.name.text, resolved);
      } else {
        for (const el of clause.namedBindings.elements) {
          map.set(el.name.text, resolved);
        }
      }
    }
  }
  return map;
}

function collectFunctionIndex(parsedFiles: ParsedFile[]): Map<string, FunctionDef[]> {
  const index = new Map<string, FunctionDef[]>();
  const add = (name: string, pf: ParsedFile, node: ts.Node) => {
    const list = index.get(name) ?? [];
    list.push({ name, file: pf.rel, text: node.getText(pf.source) });
    index.set(name, list);
  };
  for (const pf of parsedFiles) {
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name) add(node.name.text, pf, node);
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
          (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
        add(node.name.text, pf, node.initializer);
      }
      if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
        add(node.name.text, pf, node);
      }
      ts.forEachChild(node, visit);
    };
    visit(pf.source);
  }
  return index;
}

/** Names called in a text slice, e.g. `foo(` -> foo. */
function calledNames(text: string): string[] {
  const names = new Set<string>();
  const re = /\b([A-Za-z_$][\w$]*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) names.add(m[1]);
  return [...names];
}

/**
 * Expand handler text with callee bodies, depth 2. Same-file definitions win;
 * otherwise a uniquely-defined name anywhere in the repo index is used.
 * Ambiguous or missing names are left unresolved (reported by callers).
 */
export function expandWithCallees(
  seedText: string,
  seedFile: string,
  index: Map<string, FunctionDef[]>,
): { text: string; unresolved: string[] } {
  const parts = [seedText];
  const seen = new Set<string>();
  const unresolved = new Set<string>();
  let frontier = calledNames(seedText);
  for (let depth = 0; depth < 2; depth++) {
    const next: string[] = [];
    for (const name of frontier) {
      if (seen.has(name)) continue;
      seen.add(name);
      const defs = index.get(name) ?? [];
      const chosen = defs.find((d) => d.file === seedFile) ?? (defs.length === 1 ? defs[0] : undefined);
      if (!chosen) {
        unresolved.add(name);
        continue;
      }
      parts.push(chosen.text);
      next.push(...calledNames(chosen.text));
    }
    frontier = next;
  }
  return { text: parts.join('\n'), unresolved: [...unresolved] };
}

interface RawRegistration {
  method: string;
  rawPath: string;
  file: string;
  rel: string;
  line: number;
  receiver: string;
  argTexts: string[];
  argNodes: ts.Node[];
}

function extractRegistrations(pf: ParsedFile): RawRegistration[] {
  const out: RawRegistration[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        METHOD_NAMES.has(node.expression.name.text) &&
        ts.isIdentifier(node.expression.expression) &&
        RECEIVERS.has(node.expression.expression.text) &&
        node.arguments.length >= 2) {
      const rawPath = stringLiteralValue(node.arguments[0]);
      if (rawPath !== null) {
        out.push({
          method: node.expression.name.text.toUpperCase(),
          rawPath,
          file: pf.file,
          rel: pf.rel,
          line: lineOf(pf.source, node.getStart(pf.source)),
          receiver: node.expression.expression.text,
          argTexts: node.arguments.slice(1).map((a) => a.getText(pf.source)),
          argNodes: [...node.arguments.slice(1)],
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(pf.source);
  return out;
}

function joinPath(prefix: string, raw: string): string {
  if (raw === '/') return prefix || '/';
  if (!prefix || prefix === '/') return raw;
  return `${prefix.replace(/\/$/, '')}${raw.startsWith('/') ? raw : `/${raw}`}`;
}

/** `.prepare(<identifier>)` arguments whose SQL literal is nowhere in text. */
function unresolvedSqlIdentifiers(text: string): string[] {
  const bad: string[] = [];
  const re = /\.prepare\(\s*([A-Za-z_$][\w$]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const ident = m[1];
    const decl = new RegExp(`\\b${ident}\\s*=\\s*(['"\`])`);
    if (!decl.test(text)) bad.push(ident);
  }
  return bad;
}

export function collectInventory(): Inventory {
  const serverFile = path.join(APP_ROOT, 'server.ts');
  const parseErrors: string[] = [];
  const parse = (file: string): ParsedFile | null => {
    try {
      const text = fs.readFileSync(file, 'utf8');
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      return { file, rel: rel(file), source, text };
    } catch (e) {
      parseErrors.push(`${rel(file)}: ${(e as Error).message}`);
      return null;
    }
  };

  const serverParsed = parse(serverFile);
  if (!serverParsed) {
    return { routes: [], unmountedRouteFiles: [], parseErrors, scannedFiles: [] };
  }

  const allFiles = [serverFile, ...walkTsFiles(path.join(APP_ROOT, 'src'))];
  const parsedFiles = allFiles.map(parse).filter((p): p is ParsedFile => p !== null);
  const byRel = new Map(parsedFiles.map((p) => [p.rel, p]));
  const functionIndex = collectFunctionIndex(parsedFiles);
  const serverImports = importMap(serverParsed);

  // Mount prefixes: file(rel) -> prefix. server.ts itself is mounted at ''.
  const mountPrefix = new Map<string, string>([['server.ts', '']]);
  const visitMounts = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      // app.use('/prefix', factory(...)) / app.use('/prefix', importedRouter)
      if (ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'use' &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'app' &&
          node.arguments.length >= 2) {
        const prefix = stringLiteralValue(node.arguments[0]);
        const handler = node.arguments[1];
        let factoryName: string | null = null;
        if (ts.isCallExpression(handler) && ts.isIdentifier(handler.expression)) {
          factoryName = handler.expression.text;
        } else if (ts.isIdentifier(handler)) {
          factoryName = handler.text;
        }
        const target = factoryName ? serverImports.get(factoryName) : undefined;
        if (prefix !== null && target) mountPrefix.set(rel(target), prefix);
      }
      // mountRotatingAuth(app, db) style: importedFn(app, ...) mounts at ''
      if (ts.isIdentifier(node.expression) && node.arguments.length >= 1 &&
          ts.isIdentifier(node.arguments[0]) && node.arguments[0].text === 'app') {
        const target = serverImports.get(node.expression.text);
        if (target && /mount/i.test(node.expression.text)) mountPrefix.set(rel(target), '');
      }
    }
    ts.forEachChild(node, visitMounts);
  };
  visitMounts(serverParsed.source);

  const routes: RouteRecord[] = [];
  const unmountedRouteFiles: string[] = [];
  for (const pf of parsedFiles) {
    const regs = extractRegistrations(pf);
    if (regs.length === 0) continue;
    const prefix = mountPrefix.get(pf.rel);
    if (prefix === undefined) {
      // server.ts is in the map; any other route file must be mounted there.
      if (pf.rel !== 'server.ts') unmountedRouteFiles.push(pf.rel);
      continue;
    }
    for (const reg of regs) {
      if (reg.method === 'USE') continue;
      const handlerText = reg.argTexts.join('\n');
      const expanded = expandWithCallees(handlerText, pf.rel, functionIndex);
      const unresolvedHandlers = reg.argNodes
        .filter((n) => ts.isIdentifier(n))
        .map((n) => (n as ts.Identifier).text)
        .filter((name) => !functionIndex.has(name));
      routes.push({
        method: reg.method === 'ALL' ? 'ALL' : reg.method,
        path: joinPath(prefix, reg.rawPath),
        rawPath: reg.rawPath,
        file: pf.rel,
        line: reg.line,
        receiver: reg.receiver,
        handlerArgsText: reg.argTexts,
        expandedText: expanded.text,
        unresolvedSql: unresolvedSqlIdentifiers(expanded.text),
        unresolvedHandlers,
      });
    }
  }

  // De-duplicate identical registrations (same method+path+file+line cannot
  // happen; guard against a file being visited under two spellings).
  const seen = new Set<string>();
  const deduped = routes.filter((r) => {
    const key = `${r.method} ${r.path} ${r.file}:${r.line}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  void byRel;
  return {
    routes: deduped,
    unmountedRouteFiles,
    parseErrors,
    scannedFiles: parsedFiles.map((p) => p.rel),
  };
}

export function routeKey(r: RouteRecord): string {
  return `${r.method} ${r.path}`;
}

/** Tenant tables named inside string literals of the expanded handler text. */
export function tenantTablesTouched(expandedText: string): string[] {
  const literals: string[] = [];
  const re = /'([^'\n]*)'|"([^"\n]*)"|`([^`]*)`/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(expandedText))) literals.push(m[1] ?? m[2] ?? m[3] ?? '');
  const hits: string[] = [];
  for (const table of TENANT_TABLES) {
    // SQL object position only (FROM/INTO/UPDATE/JOIN <table>): the bare word
    // "leads" in an error string ("leads array required") is not a table touch.
    const needle = new RegExp(`\\b(?:FROM|INTO|UPDATE|JOIN)\\s+["'\`]?${table}["'\`]?\\b`, 'i');
    if (literals.some((lit) => needle.test(lit))) hits.push(table);
  }
  return hits;
}

/**
 * Heuristic tenant-filter evidence in expanded handler text:
 *  - SQL predicate on a tenant column (`user_id = ?`, `workspace_id IN ...`)
 *  - row-ownership comparison (`row.user_id !== user.id` and mirror)
 * This is a heuristic over source, not a runtime proof; see file header.
 */
export function hasTenantFilter(expandedText: string): boolean {
  const patterns = [
    /\b(user_id|workspace_id|tenant_id)\s*=\s*\?/,
    /\b(user_id|workspace_id|tenant_id)\s+IN\s*\(/i,
    /\b(user_id|workspace_id|tenant_id)\s*!==?\s*(user|session|caller|tenant|workspace)\b/i,
    /\b(user|session|caller)\.id\s*!==?\s*[\w.]*\b(user_id|workspace_id|tenant_id)\b/i,
    /\bowner_(id|user_id)\s*(!==?|=)/,
    // Scoped write: INSERT listing the tenant column, executed with the
    // session identity in the same expanded handler (e.g. .run(..., user.id)
    // or ctx.userId threaded from requireAuth).
    /\bINSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+)?INTO\s+\w+\s*\([^)]*\b(user_id|workspace_id|tenant_id)\b[^)]*\)/is,
  ];
  const insertScoped =
    patterns[5].test(expandedText) &&
    /\.(run|get|all)\s*\([^)]*\b(user\.id|userId|workspaceId|tenantId|ctx\.userId|input\.userId)\b/.test(expandedText);
  return patterns.slice(0, 5).some((p) => p.test(expandedText)) || insertScoped;
}

/** True when the handler (or its registration) invokes the admin gate. */
export function isAdminGated(route: RouteRecord, prefixGateTextByPath: Map<string, string>): boolean {
  void prefixGateTextByPath;
  const inArgs = route.handlerArgsText.some((t) => /\b(requireAdmin|adminAuth|adminGate|requireAdminSecret)\b/.test(t));
  if (inArgs) return true;
  // Gate called as the handler's first line of defence: `if (!requireAdmin(req, res)) return;`
  return /\b(requireAdmin|adminAuth|adminGate)\s*\(/.test(route.expandedText);
}

// ---------------------------------------------------------------------------
// Source scans (checks 3 and 4)
// ---------------------------------------------------------------------------

export interface ScanHit {
  file: string;
  line: number;
  snippet: string;
}

/** Files in scope for the secret-comparison scan: auth / mcp / admin modules. */
export function authModuleFiles(): string[] {
  const files = new Set<string>();
  const server = path.join(APP_ROOT, 'server.ts');
  if (fs.existsSync(server)) files.add(server);
  const mcpDir = path.join(APP_ROOT, 'src', 'mcp');
  for (const f of walkTsFiles(mcpDir)) files.add(f);
  const nameRe = /(auth|admin|credential|token|secret)/i;
  for (const f of walkTsFiles(path.join(APP_ROOT, 'src'))) {
    if (nameRe.test(path.basename(f))) files.add(f);
  }
  return [...files].sort();
}

/** All product source files (server.ts + src/**.ts) for the NODE_ENV scan. */
export function productSourceFiles(): string[] {
  const files = [path.join(APP_ROOT, 'server.ts'), ...walkTsFiles(path.join(APP_ROOT, 'src'))];
  return [...new Set(files)].sort();
}

function parseFile(file: string): ParsedFile {
  const text = fs.readFileSync(file, 'utf8');
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  return { file, rel: rel(file), source, text };
}

const SECRET_NAME_RE = /secret|token|password|passwd|credential|api[_-]?key|signature|hmac/i;

function operandName(node: ts.Node): string {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && node.argumentExpression &&
      (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))) {
    return node.argumentExpression.text;
  }
  return '';
}

function isTrivialOperand(node: ts.Node): boolean {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return true;
  if (ts.isNumericLiteral(node)) return true;
  if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.UndefinedKeyword) return true;
  if (node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword) return true;
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) return true;
  return false;
}

function isValueOperand(node: ts.Node): boolean {
  return ts.isIdentifier(node) || ts.isPropertyAccessExpression(node) ||
    ts.isElementAccessExpression(node) || ts.isCallExpression(node);
}

const EQUALITY_OPS = new Set([
  ts.SyntaxKind.EqualsEqualsToken,
  ts.SyntaxKind.EqualsEqualsEqualsToken,
  ts.SyntaxKind.ExclamationEqualsToken,
  ts.SyntaxKind.ExclamationEqualsEqualsToken,
]);

/**
 * Check 3 detector: a secret-like variable compared with ===/==/!==/!= to a
 * non-trivial value. Existence/type checks (`x !== undefined`, `x === ''`,
 * `typeof x === 'string'`, `x.length === 0`) are not secret comparisons.
 */
export function findSecretComparisons(files: string[]): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const file of files) {
    const pf = parseFile(file);
    const lines = pf.text.split('\n');
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && EQUALITY_OPS.has(node.operatorToken.kind)) {
        const left = node.left;
        const right = node.right;
        const leftIsTypeof = ts.isTypeOfExpression(left);
        const rightIsTypeof = ts.isTypeOfExpression(right);
        if (!leftIsTypeof && !rightIsTypeof) {
          const leftName = operandName(left);
          const rightName = operandName(right);
          const leftSecret = SECRET_NAME_RE.test(leftName);
          const rightSecret = SECRET_NAME_RE.test(rightName);
          const flagged =
            (leftSecret && isValueOperand(right) && !isTrivialOperand(right)) ||
            (rightSecret && isValueOperand(left) && !isTrivialOperand(left));
          // `.length` accesses are size checks, not secret comparisons.
          const isLengthCheck = (n: ts.Node) => ts.isPropertyAccessExpression(n) && n.name.text === 'length';
          if (flagged && !isLengthCheck(left) && !isLengthCheck(right)) {
            const line = lineOf(pf.source, node.getStart(pf.source));
            hits.push({ file: pf.rel, line, snippet: (lines[line - 1] ?? '').trim() });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(pf.source);
  }
  return hits;
}

const PRIVILEGE_NAME_RE = /\b(isFounder|isAdmin|is_founder|is_admin|requireAdmin|founder|permission|can[A-Z]\w*|hasRole|isSuperuser)\b/;

/**
 * Check 4 detector: NODE_ENV inside an if/conditional predicate that also
 * names a founder/admin/permission predicate. The predicate text is the
 * condition expression of the IfStatement / ConditionalExpression.
 */
export function findNodeEnvPrivilegePredicates(files: string[]): ScanHit[] {
  const hits: ScanHit[] = [];
  for (const file of files) {
    const pf = parseFile(file);
    const lines = pf.text.split('\n');
    const checkCondition = (cond: ts.Node) => {
      const text = cond.getText(pf.source);
      if (!/process\.env\.NODE_ENV/.test(text)) return;
      if (!PRIVILEGE_NAME_RE.test(text)) return;
      const at = text.indexOf('process.env.NODE_ENV');
      const line = lineOf(pf.source, cond.getStart(pf.source) + at);
      hits.push({ file: pf.rel, line, snippet: (lines[line - 1] ?? '').trim() });
    };
    const visit = (node: ts.Node): void => {
      if (ts.isIfStatement(node)) checkCondition(node.expression);
      if (ts.isConditionalExpression(node)) checkCondition(node.condition);
      ts.forEachChild(node, visit);
    };
    visit(pf.source);
  }
  return hits;
}

// ---------------------------------------------------------------------------
// Allowlist
// ---------------------------------------------------------------------------

export interface AllowlistEntry {
  route: string; // "METHOD /full/path"
  table: string;
  reason: string;
}

export const ALLOWLIST_PATH = path.join(APP_ROOT, 'tests', 'security-invariants.allowlist.json');

export function loadAllowlist(): AllowlistEntry[] {
  const raw = fs.readFileSync(ALLOWLIST_PATH, 'utf8');
  const parsed = JSON.parse(raw) as { allowlist?: AllowlistEntry[] };
  if (!Array.isArray(parsed.allowlist)) {
    throw new Error(`allowlist file ${ALLOWLIST_PATH} has no "allowlist" array — not provable`);
  }
  return parsed.allowlist;
}
