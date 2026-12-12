/**
 * schema.ts — a small JSON Schema validator for the subset this surface uses.
 *
 * The tool contracts are JSON Schema (draft-07 style) so they can be published
 * verbatim to any MCP client. Validating them needs a validator; pulling in a
 * full validator package for one surface is overkill, so this module implements
 * exactly the keywords the contracts use: type, properties, required,
 * additionalProperties, enum, minimum, maximum, minLength, maxLength, pattern,
 * items, $ref and type arrays (used for nullable fields).
 *
 * It returns human-readable error strings; an empty array means valid. It is a
 * validator, not a schema processor: no $schema resolution, no formats, no
 * dependentRequired. That keeps it auditable and dependency-free.
 */

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  items?: JsonSchema;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  description?: string;
  default?: unknown;
}

type Path = string;

const TYPE_NAMES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function matchesType(value: unknown, type: string): boolean {
  switch (type) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return false;
  }
}

function resolveRef(root: JsonSchema, ref: string): JsonSchema | null {
  if (!ref.startsWith('#/')) return null;
  let node: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    const key = segment.replace(/~1/g, '/').replace(/~0/g, '~');
    if (node === null || typeof node !== 'object') return null;
    node = (node as Record<string, unknown>)[key];
  }
  return node && typeof node === 'object' ? (node as JsonSchema) : null;
}

export function validateSchema(
  root: JsonSchema,
  schema: JsonSchema,
  value: unknown,
  path: Path = '$',
  seen: Set<string> = new Set(),
): string[] {
  const errors: string[] = [];

  if (schema.$ref) {
    if (seen.has(schema.$ref)) return errors; // cycle: nothing more to check
    seen.add(schema.$ref);
    const resolved = resolveRef(root, schema.$ref);
    if (!resolved) return [`${path}: unresolvable $ref ${schema.$ref}`];
    return validateSchema(root, resolved, value, path, seen);
  }

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => TYPE_NAMES.has(t) && matchesType(value, t))) {
      errors.push(`${path}: expected ${types.join(' | ')}, got ${describeType(value)}`);
      return errors; // further keywords are meaningless on the wrong type
    }
  }

  if (schema.enum && !schema.enum.some((candidate) => deepEqual(candidate, value))) {
    errors.push(`${path}: expected one of ${JSON.stringify(schema.enum)}, got ${JSON.stringify(value)}`);
  }

  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: string shorter than ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: string longer than ${schema.maxLength} characters`);
    }
    if (schema.pattern !== undefined) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(schema.pattern);
      } catch {
        errors.push(`${path}: invalid pattern in schema`);
        return errors;
      }
      if (!re.test(value)) errors.push(`${path}: string does not match ${schema.pattern}`);
    }
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) {
      errors.push(`${path}: ${value} is less than minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      errors.push(`${path}: ${value} is greater than maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => {
      errors.push(...validateSchema(root, schema.items as JsonSchema, item, `${path}[${index}]`, seen));
    });
  }

  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in obj)) errors.push(`${path}: missing required property "${key}"`);
    }
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(properties)) {
      if (key in obj) {
        errors.push(...validateSchema(root, child as JsonSchema, obj[key], `${path}.${key}`, seen));
      }
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) errors.push(`${path}: unexpected property "${key}"`);
      }
    } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) {
          errors.push(
            ...validateSchema(root, schema.additionalProperties as JsonSchema, obj[key], `${path}.${key}`, seen),
          );
        }
      }
    }
  }

  return errors;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aa = a as Record<string, unknown>;
  const bb = b as Record<string, unknown>;
  const ka = Object.keys(aa);
  const kb = Object.keys(bb);
  if (ka.length !== kb.length) return false;
  return ka.every((key) => deepEqual(aa[key], bb[key]));
}

/** True when `value` satisfies `schema`. */
export function isValid(root: JsonSchema, schema: JsonSchema, value: unknown): boolean {
  return validateSchema(root, schema, value).length === 0;
}

/** Format validator errors for a JSON-RPC invalid-params message. */
export function formatErrors(errors: string[]): string {
  return errors.length === 1 ? errors[0] : errors.join('; ');
}