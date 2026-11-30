// Helpers that read the trimmed Jellyfin 12.4 OpenAPI document in test/fixtures and copy how
// ASP.NET Core and System.Text.Json bind requests, so the fake Jellyfin accepts and rejects
// the same requests the real server does.

import { readFileSync } from 'node:fs';
import path from 'node:path';

// The fake handles loosely typed JSON everywhere, so it uses `any` on purpose.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Obj = Record<string, any>;

export const SPEC: Obj = JSON.parse(
  readFileSync(new URL('../fixtures/openapi-subset.json', import.meta.url), 'utf8'),
) as Obj;
export const SCHEMAS: Record<string, Obj> = SPEC.components.schemas as Record<string, Obj>;
export const ZERO_ID = '0'.repeat(32);
/** Schemas the fixture trims to a few properties; they are not checked. */
const STUB_DESCRIPTION = 'Trimmed copy for the tests.';

export function isPlainObject(value: unknown): value is Obj {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function isStub(name: string | undefined): boolean {
  return name !== undefined && SCHEMAS[name]?.description === STUB_DESCRIPTION;
}

export interface ResolvedSchema {
  schema: Obj;
  /** Name of the last component schema followed through $ref. */
  name: string | undefined;
  nullable: boolean;
}

/** Follows $ref and single-element allOf, the two ways the Jellyfin document nests schemas. */
export function resolveSchema(input: unknown): ResolvedSchema {
  let schema: Obj = isPlainObject(input) ? input : {};
  let name: string | undefined;
  let nullable = schema.nullable === true;
  for (let depth = 0; depth < 16; depth++) {
    if (typeof schema.$ref === 'string') {
      name = schema.$ref.slice(schema.$ref.lastIndexOf('/') + 1);
      schema = SCHEMAS[name] ?? {};
    } else if (Array.isArray(schema.allOf) && schema.allOf.length === 1) {
      schema = isPlainObject(schema.allOf[0]) ? schema.allOf[0] : {};
    } else {
      break;
    }
    nullable ||= schema.nullable === true;
  }
  return { schema, name, nullable };
}

export function isObjectSchema(schema: Obj): boolean {
  return schema.type === 'object' || isPlainObject(schema.properties);
}

/** Matches an enum value the way JsonStringEnumConverter does: any case, or its number. */
export function enumValue(values: readonly unknown[], value: unknown): string | undefined {
  if (typeof value === 'string') {
    const wanted = value.trim().toLowerCase();
    const match = values.find((candidate) => typeof candidate === 'string' && candidate.toLowerCase() === wanted);
    if (typeof match === 'string') return match;
    return /^-?\d+$/.test(value.trim()) ? enumValue(values, Number(value)) : undefined;
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < values.length) {
    const match = values[value];
    return typeof match === 'string' ? match : undefined;
  }
  return undefined;
}

/** Parses the Guid formats .NET accepts and returns the 32-hex "N" form Jellyfin prints. */
export function parseGuid(value: string): string | undefined {
  const text = value.trim().toLowerCase();
  if (/^[0-9a-f]{32}$/.test(text)) return text;
  const match = /^([({]?)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})([)}]?)$/.exec(text);
  if (!match) return undefined;
  const [, open, body, close] = match;
  const wrapped = open === '' ? close === '' : (open === '{' && close === '}') || (open === '(' && close === ')');
  return wrapped && body ? body.replaceAll('-', '') : undefined;
}

/** Case-insensitive property read, like System.Text.Json with PropertyNameCaseInsensitive. */
export function getCI(object: unknown, key: string): unknown {
  if (!isPlainObject(object)) return undefined;
  if (key in object) return object[key];
  const lower = key.toLowerCase();
  for (const [name, value] of Object.entries(object)) if (name.toLowerCase() === lower) return value;
  return undefined;
}

export function hasCI(object: unknown, key: string): boolean {
  if (!isPlainObject(object)) return false;
  const lower = key.toLowerCase();
  return Object.keys(object).some((name) => name.toLowerCase() === lower);
}

/** Jellyfin writes JSON with JsonIgnoreCondition.WhenWritingNull. */
export function stripNulls<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripNulls(item)) as T;
  if (!isPlainObject(value)) return value;
  const out: Obj = {};
  for (const [key, item] of Object.entries(value)) {
    if (item === null || item === undefined) continue;
    out[key] = stripNulls(item);
  }
  return out as T;
}

/** Linux path normalisation: absolute, no "." or "..", no trailing slash. */
export function normalizePath(value: string): string {
  const normalized = path.posix.normalize(value.startsWith('/') ? value : `/${value}`);
  return normalized.length > 1 ? normalized.replace(/\/+$/, '') : normalized;
}

export function parentOf(value: string): string {
  return path.posix.dirname(value);
}

/** Compares like System.Version: a missing component counts as -1. */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 4; i++) {
    const x = left[i] ?? -1;
    const y = right[i] ?? -1;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

const DOTNET_TYPES: Record<string, string> = {
  boolean: 'System.Boolean',
  'integer/int32': 'System.Int32',
  'integer/int64': 'System.Int64',
  integer: 'System.Int32',
  'number/double': 'System.Double',
  'number/float': 'System.Single',
  number: 'System.Double',
  'string/uuid': 'System.Guid',
  'string/date-time': 'System.DateTime',
  string: 'System.String',
};

function dotnetType(resolved: ResolvedSchema): string {
  const { schema, name } = resolved;
  if (name && (Array.isArray(schema.enum) || isObjectSchema(schema))) return name;
  if (schema.type === 'array') return `${dotnetType(resolveSchema(schema.items))}[]`;
  const key = schema.format ? `${schema.type}/${schema.format}` : String(schema.type);
  return DOTNET_TYPES[key] ?? DOTNET_TYPES[String(schema.type)] ?? 'System.Object';
}

export function conversionError(resolved: ResolvedSchema, where: string): string {
  return `The JSON value could not be converted to ${dotnetType(resolved)}. Path: ${where} | LineNumber: 0 | BytePositionInLine: 0.`;
}

/** C# value types reject null; reference types accept it (then fail [Required] validation). */
function isValueType(schema: Obj): boolean {
  if (Array.isArray(schema.enum)) return true;
  if (schema.type === 'boolean' || schema.type === 'integer' || schema.type === 'number') return true;
  return schema.type === 'string' && (schema.format === 'uuid' || schema.format === 'date-time');
}

function isNumeric(value: unknown, integer: boolean): boolean {
  if (typeof value === 'number') return Number.isFinite(value) && (!integer || Number.isInteger(value));
  // Jellyfin sets JsonNumberHandling.AllowReadingFromString.
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) && (!integer || Number.isInteger(number));
  }
  return false;
}

export interface Findings {
  /** ASP.NET ModelState errors, keyed like "$.Prop". */
  errors: Record<string, string[]>;
  /** Things the real server would silently ignore; the tests treat them as problems. */
  notes: string[];
}

export function newFindings(): Findings {
  return { errors: {}, notes: [] };
}

function addError(findings: Findings, where: string, message: string): void {
  (findings.errors[where] ??= []).push(message);
}

function lastSegment(where: string): string {
  return where.replace(/\[\d+\]$/, '').split('.').pop() ?? where;
}

/**
 * Checks a request body the way System.Text.Json plus MVC model validation would.
 * Errors make the request fail with 400; notes record keys Jellyfin would drop.
 */
export function validate(value: unknown, input: unknown, where: string, findings: Findings): void {
  const resolved = resolveSchema(input);
  const { schema, name, nullable } = resolved;
  if (value === undefined || isStub(name)) return;
  if (value === null) {
    if (nullable) return;
    if (isValueType(schema)) addError(findings, where, conversionError(resolved, where));
    // MVC treats non-nullable reference properties as [Required].
    else if (where !== '$') addError(findings, where, `The ${lastSegment(where)} field is required.`);
    return;
  }
  if (Array.isArray(schema.enum)) {
    if (enumValue(schema.enum, value) === undefined) addError(findings, where, conversionError(resolved, where));
    return;
  }
  switch (schema.type) {
    case 'boolean':
      if (typeof value !== 'boolean') addError(findings, where, conversionError(resolved, where));
      return;
    case 'integer':
    case 'number':
      if (!isNumeric(value, schema.type === 'integer')) addError(findings, where, conversionError(resolved, where));
      return;
    case 'string':
      if (typeof value !== 'string') {
        addError(findings, where, conversionError(resolved, where));
      } else if (schema.format === 'uuid' && parseGuid(value) === undefined) {
        addError(findings, where, conversionError(resolved, where));
      } else if (schema.format === 'date-time' && Number.isNaN(Date.parse(value))) {
        addError(findings, where, conversionError(resolved, where));
      } else if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
        addError(
          findings,
          where,
          `The field ${lastSegment(where)} must be a string or array type with a minimum length of '${schema.minLength}'.`,
        );
      }
      return;
    case 'array':
      if (!Array.isArray(value)) {
        addError(findings, where, conversionError(resolved, where));
        return;
      }
      value.forEach((item, index) => validate(item, schema.items, `${where}[${index}]`, findings));
      return;
    default:
      break;
  }
  if (!isObjectSchema(schema)) return;
  if (!isPlainObject(value)) {
    addError(findings, where, conversionError(resolved, where));
    return;
  }
  const properties: Obj = isPlainObject(schema.properties) ? schema.properties : {};
  const byLower = new Map(Object.keys(properties).map((key) => [key.toLowerCase(), key]));
  for (const [key, item] of Object.entries(value)) {
    const property = byLower.get(key.toLowerCase());
    if (property !== undefined) {
      validate(item, properties[property], `${where}.${key}`, findings);
    } else if (isPlainObject(schema.additionalProperties)) {
      validate(item, schema.additionalProperties, `${where}.${key}`, findings);
    } else if (schema.additionalProperties !== true) {
      findings.notes.push(`${where}.${key} is not a property of ${name ?? 'the object'}; Jellyfin ignores it`);
    }
  }
  for (const required of Array.isArray(schema.required) ? (schema.required as string[]) : []) {
    if (getCI(value, required) === undefined) addError(findings, `${where}.${required}`, `The ${required} field is required.`);
  }
}

/** Values a C# class gets from its constructor, as far as the schema can tell. */
export function defaultsFor(input: unknown, depth = 0): unknown {
  // A property's default sits next to its allOf, so read it before resolving.
  if (isPlainObject(input) && input.default !== undefined) return clone(input.default);
  const { schema, name } = resolveSchema(input);
  if (isStub(name)) return {};
  if (schema.default !== undefined) return clone(schema.default);
  if (Array.isArray(schema.enum)) return schema.enum[0];
  switch (schema.type) {
    case 'boolean':
      return false;
    case 'integer':
    case 'number':
      return 0;
    case 'string':
      if (schema.format === 'uuid') return ZERO_ID;
      return schema.format === 'date-time' ? undefined : '';
    case 'array':
      return [];
    default:
      break;
  }
  if (!isObjectSchema(schema)) return undefined;
  const out: Obj = {};
  if (depth > 4 || !isPlainObject(schema.properties)) return out;
  for (const [key, property] of Object.entries(schema.properties as Obj)) {
    const resolved = resolveSchema(property);
    if (resolved.nullable || resolved.schema.format === 'date-time') continue;
    const value = defaultsFor(property, depth + 1);
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * Builds the object System.Text.Json would produce: properties missing from the JSON keep the
 * class defaults (`base`), unknown keys are dropped, names match case-insensitively, enum and
 * Guid values come out in Jellyfin's spelling. Call validate() first.
 */
export function materialize(value: unknown, input: unknown, base?: unknown): unknown {
  const resolved = resolveSchema(input);
  const { schema, name } = resolved;
  if (value === null || value === undefined) return undefined;
  if (isStub(name)) return clone(value);
  if (Array.isArray(schema.enum)) return enumValue(schema.enum, value) ?? value;
  switch (schema.type) {
    case 'boolean':
      return value;
    case 'integer':
    case 'number':
      return typeof value === 'string' && isNumeric(value, false) ? Number(value) : value;
    case 'string':
      if (typeof value === 'string' && schema.format === 'uuid') return parseGuid(value) ?? value;
      return value;
    case 'array':
      return Array.isArray(value) ? value.map((item) => materialize(item, schema.items) ?? null) : value;
    default:
      break;
  }
  if (!isObjectSchema(schema) || !isPlainObject(value)) return clone(value);
  const properties: Obj = isPlainObject(schema.properties) ? schema.properties : {};
  if (Object.keys(properties).length === 0 && schema.additionalProperties !== false) {
    // A dictionary such as ProviderIds: keep every key.
    const out: Obj = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = isPlainObject(schema.additionalProperties) ? (materialize(item, schema.additionalProperties) ?? null) : item;
    }
    return out;
  }
  const out: Obj = isPlainObject(base) ? clone(base) : ((defaultsFor(schema) as Obj | undefined) ?? {});
  const byLower = new Map(Object.keys(properties).map((key) => [key.toLowerCase(), key]));
  for (const [key, item] of Object.entries(value)) {
    const property = byLower.get(key.toLowerCase());
    if (property === undefined) continue;
    if (item === null) {
      delete out[property];
      continue;
    }
    // Nested objects are rebuilt from their own class defaults, not from the stored value.
    const nestedBase = isPlainObject(base) ? base[property] : undefined;
    const converted = materialize(item, properties[property], nestedBase);
    if (converted === undefined) delete out[property];
    else out[property] = converted;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Query strings

export interface BoundQuery {
  values: Obj;
  errors: Record<string, string[]>;
  notes: string[];
}

/** Array parameters bound by ASP.NET's default binder: only repeated keys make more elements. */
const NEVER_SPLIT = new Set([
  'POST /Library/VirtualFolders paths',
  'GET /System/ActivityLog/Entries sortBy',
  'GET /System/ActivityLog/Entries sortOrder',
]);

function convertScalar(raw: string, input: unknown): { ok: true; value: unknown } | { ok: false } {
  const { schema } = resolveSchema(input);
  if (Array.isArray(schema.enum)) {
    const value = enumValue(schema.enum, raw);
    return value === undefined ? { ok: false } : { ok: true, value };
  }
  switch (schema.type) {
    case 'boolean': {
      const lower = raw.trim().toLowerCase();
      return lower === 'true' || lower === 'false' ? { ok: true, value: lower === 'true' } : { ok: false };
    }
    case 'integer':
      return /^\s*[-+]?\d+\s*$/.test(raw) ? { ok: true, value: Number(raw) } : { ok: false };
    case 'number':
      return isNumeric(raw, false) ? { ok: true, value: Number(raw) } : { ok: false };
    case 'string':
      if (schema.format === 'uuid') {
        const value = parseGuid(raw);
        return value === undefined ? { ok: false } : { ok: true, value };
      }
      if (schema.format === 'date-time') {
        return Number.isNaN(Date.parse(raw)) ? { ok: false } : { ok: true, value: new Date(raw).toISOString() };
      }
      return { ok: true, value: raw };
    default:
      return { ok: true, value: raw };
  }
}

/**
 * Binds the query string of a request to an operation's parameters: names match
 * case-insensitively, empty values count as absent, comma- or pipe-delimited arrays are split
 * the way Jellyfin's CommaDelimitedArrayModelBinder does, and invalid array elements are dropped.
 */
export function bindQuery(endpoint: string, operation: Obj, search: URLSearchParams): BoundQuery {
  const result: BoundQuery = { values: {}, errors: {}, notes: [] };
  const grouped = new Map<string, { key: string; values: string[] }>();
  for (const [key, value] of search) {
    const lower = key.toLowerCase();
    const entry = grouped.get(lower) ?? { key, values: [] };
    entry.values.push(value);
    grouped.set(lower, entry);
  }
  const parameters: Obj[] = (Array.isArray(operation.parameters) ? operation.parameters : []).filter(
    (parameter: Obj) => parameter.in === 'query',
  );
  const known = new Set(parameters.map((parameter) => String(parameter.name).toLowerCase()));
  for (const [lower, entry] of grouped) {
    // Legacy and modern ways to pass a token are read by the authentication code, not bound.
    if (known.has(lower) || lower === 'api_key' || lower === 'apikey') continue;
    result.notes.push(`query parameter "${entry.key}" is not a parameter of ${endpoint}; Jellyfin ignores it`);
  }
  for (const parameter of parameters) {
    const name = String(parameter.name);
    const schema: Obj = isPlainObject(parameter.schema) ? parameter.schema : {};
    const raw = (grouped.get(name.toLowerCase())?.values ?? []).filter((value) => value !== '');
    if (schema.type === 'array') {
      let parts = raw;
      if (raw.length === 1 && !NEVER_SPLIT.has(`${endpoint} ${name}`)) {
        const delimiter = /pipe delimited/i.test(String(parameter.description ?? '')) ? '|' : ',';
        parts = (raw[0] ?? '').split(delimiter).map((part) => part.trim()).filter((part) => part !== '');
      }
      if (parts.length === 0) {
        if (parameter.required) (result.errors[name] ??= []).push(`The ${name} field is required.`);
        continue;
      }
      const values: unknown[] = [];
      for (const part of parts) {
        const converted = convertScalar(part, schema.items);
        if (converted.ok) values.push(converted.value);
        else if (NEVER_SPLIT.has(`${endpoint} ${name}`)) (result.errors[name] ??= []).push(`The value '${part}' is not valid.`);
        else result.notes.push(`${endpoint}: "${part}" is not a valid value for ${name}; Jellyfin drops it`);
      }
      result.values[name] = values;
      continue;
    }
    const first = raw[0];
    if (first === undefined) {
      if (parameter.required) (result.errors[name] ??= []).push(`The ${name} field is required.`);
      else if (schema.default !== undefined) result.values[name] = schema.default;
      continue;
    }
    if (raw.length > 1) result.notes.push(`${endpoint}: ${name} was given ${raw.length} times; Jellyfin uses the first`);
    const converted = convertScalar(first, schema);
    if (!converted.ok) {
      (result.errors[name] ??= []).push(`The value '${first}' is not valid for ${name}.`);
      continue;
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern, 'u').test(first)) {
      (result.errors[name] ??= []).push(`The field ${name} must match the regular expression '${schema.pattern}'.`);
      continue;
    }
    result.values[name] = converted.value;
  }
  return result;
}
