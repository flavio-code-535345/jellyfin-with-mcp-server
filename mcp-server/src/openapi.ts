// Index over Jellyfin's own OpenAPI document (/api-docs/openapi.json), so agents can find
// and understand any endpoint, including ones added by plugins, without guessing.

import { isPlainObject, type JsonObject } from './util.ts';

export interface OperationParam {
  name: string;
  in: string;
  required: boolean;
  type: string;
  description?: string;
}

export interface Operation {
  method: string;
  path: string;
  operationId: string;
  summary: string;
  description: string;
  tags: string[];
  deprecated: boolean;
  /** Authorization policies, e.g. RequiresElevation. Empty for anonymous endpoints. */
  policies: string[];
  params: OperationParam[];
  raw: JsonObject;
}

export interface SearchHit {
  method: string;
  path: string;
  operationId: string;
  summary: string;
  tags: string[];
  policies: string[];
  deprecated?: boolean;
  score: number;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

/** Splits camelCase, PascalCase, paths and punctuation into lowercase words, lightly stemmed. */
export function tokenize(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 || /\d/.test(word))
    .map(stem);
}

/** Compares tags loosely: "plugins" finds "Plugin"; "library structure" and "librarystructure" find "LibraryStructure". */
function tagKey(tag: string): string {
  return tokenize(tag).join('');
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  if (word.length > 3 && word.endsWith('es') && /(ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1);
  return word;
}

export class OpenApiIndex {
  readonly operations: Operation[] = [];
  readonly version: string;
  private readonly schemas: JsonObject;
  private readonly searchText = new Map<Operation, { path: Set<string>; summary: Set<string>; tags: Set<string>; params: Set<string>; description: Set<string> }>();

  constructor(spec: unknown) {
    if (!isPlainObject(spec) || !isPlainObject(spec.paths)) throw new Error('The server did not return a valid OpenAPI document');
    const info = isPlainObject(spec.info) ? spec.info : {};
    this.version = asString(info.version);
    const components = isPlainObject(spec.components) ? spec.components : {};
    this.schemas = isPlainObject(components.schemas) ? components.schemas : {};

    for (const [path, item] of Object.entries(spec.paths)) {
      if (!isPlainObject(item)) continue;
      const shared = Array.isArray(item.parameters) ? item.parameters : [];
      for (const method of METHODS) {
        const op = item[method];
        if (!isPlainObject(op)) continue;
        const params = [...shared, ...(Array.isArray(op.parameters) ? op.parameters : [])]
          .map((param) => this.resolve(param))
          .filter(isPlainObject)
          .map((param) => ({
            name: asString(param.name),
            in: asString(param.in),
            required: param.required === true,
            type: this.typeName(param.schema, 0),
            ...(asString(param.description) ? { description: asString(param.description) } : {}),
          }));
        const policies = new Set<string>();
        if (Array.isArray(op.security)) {
          for (const requirement of op.security) {
            if (!isPlainObject(requirement)) continue;
            for (const scopes of Object.values(requirement)) {
              if (Array.isArray(scopes)) for (const scope of scopes) if (typeof scope === 'string') policies.add(scope);
            }
          }
        }
        const operation: Operation = {
          method: method.toUpperCase(),
          path,
          operationId: asString(op.operationId) || `${method.toUpperCase()} ${path}`,
          summary: asString(op.summary),
          description: asString(op.description),
          tags: Array.isArray(op.tags) ? op.tags.filter((tag): tag is string => typeof tag === 'string') : [],
          deprecated: op.deprecated === true,
          policies: [...policies],
          params,
          raw: op,
        };
        this.operations.push(operation);
        this.searchText.set(operation, {
          path: new Set([...tokenize(path), ...tokenize(operation.operationId)]),
          summary: new Set(tokenize(operation.summary)),
          tags: new Set(operation.tags.flatMap(tokenize)),
          params: new Set(params.flatMap((param) => tokenize(param.name))),
          description: new Set(tokenize(operation.description)),
        });
      }
    }
  }

  tags(): Array<{ tag: string; operations: number }> {
    const counts = new Map<string, number>();
    for (const op of this.operations) for (const tag of op.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([tag, operations]) => ({ tag, operations }));
  }

  search(query: string, options: { tag?: string; method?: string; limit?: number; includeDeprecated?: boolean } = {}): SearchHit[] {
    const limit = options.limit ?? 20;
    const trimmed = query.trim();
    const words = [...new Set(tokenize(trimmed))];
    const pathPrefix = trimmed.startsWith('/') ? trimmed.toLowerCase() : undefined;
    const wantedTag = options.tag ? tagKey(options.tag) : undefined;
    const hits: SearchHit[] = [];

    for (const op of this.operations) {
      if (wantedTag !== undefined && !op.tags.some((tag) => tagKey(tag) === wantedTag)) continue;
      if (options.method && op.method !== options.method.toUpperCase()) continue;
      if (op.deprecated && !options.includeDeprecated && !pathPrefix) continue;
      const text = this.searchText.get(op);
      if (!text) continue;

      let score = 0;
      let matched = 0;
      if (pathPrefix && op.path.toLowerCase().startsWith(pathPrefix)) score += 100 - Math.min(50, op.path.length - pathPrefix.length);
      for (const word of words) {
        let wordScore = 0;
        if (text.path.has(word)) wordScore += 3;
        if (text.summary.has(word)) wordScore += 2;
        if (text.tags.has(word)) wordScore += 2;
        if (text.params.has(word)) wordScore += 1;
        if (text.description.has(word)) wordScore += 1;
        if (wordScore === 0 && word.length >= 4) {
          // Partial match ("config" in "configuration").
          for (const candidate of [...text.path, ...text.summary]) {
            if (candidate.startsWith(word) || (word.startsWith(candidate) && candidate.length >= 4)) {
              wordScore = 1;
              break;
            }
          }
        }
        if (wordScore > 0) matched += 1;
        score += wordScore;
      }
      if (words.length > 1 && matched === words.length) score += 3 * words.length;
      if (words.length === 0 && !pathPrefix) score = 1;
      if (op.deprecated) score -= 2;
      if (score <= 0) continue;
      hits.push({
        method: op.method,
        path: op.path,
        operationId: op.operationId,
        summary: op.summary,
        tags: op.tags,
        policies: op.policies,
        ...(op.deprecated ? { deprecated: true } : {}),
        score,
      });
    }

    return hits
      .sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
      .slice(0, limit);
  }

  find(by: { operationId?: string; method?: string; path?: string }): Operation | undefined {
    if (by.operationId) {
      const id = by.operationId.toLowerCase();
      return this.operations.find((op) => op.operationId.toLowerCase() === id);
    }
    if (by.path) {
      const wanted = by.path.split('?')[0]?.replace(/\/+$/, '').toLowerCase() ?? '';
      const method = by.method?.toUpperCase();
      const candidates = this.operations.filter((op) => !method || op.method === method);
      const exact = candidates.find((op) => op.path.toLowerCase() === wanted);
      if (exact) return exact;
      // Match concrete paths against templates: /Items/123 → /Items/{itemId}.
      return candidates.find((op) => templateMatches(op.path, wanted));
    }
    return undefined;
  }

  hasSchema(name: string): boolean {
    return isPlainObject(this.schemas[name]);
  }

  schemaNames(): string[] {
    return Object.keys(this.schemas).sort();
  }

  /** Compact, readable description of one operation. */
  describeOperation(op: Operation, depth = 2): Record<string, unknown> {
    const out: Record<string, unknown> = {
      method: op.method,
      path: op.path,
      operationId: op.operationId,
      summary: op.summary,
      ...(op.description ? { description: op.description } : {}),
      tags: op.tags,
      auth: op.policies.length > 0 ? op.policies : 'none (anonymous)',
      ...(op.deprecated ? { deprecated: true } : {}),
    };
    if (op.params.length > 0) {
      out.parameters = op.params.map((param) => ({
        name: param.required ? `${param.name}*` : param.name,
        in: param.in,
        type: param.type,
        ...(param.description ? { description: param.description } : {}),
      }));
    }
    const body = this.resolve(op.raw.requestBody);
    if (isPlainObject(body) && isPlainObject(body.content)) {
      const [contentType, media] = Object.entries(body.content)[0] ?? [];
      const schema = isPlainObject(media) ? media.schema : undefined;
      out.requestBody = {
        contentType,
        ...(body.required === true ? { required: true } : {}),
        ...(asString(body.description) ? { description: asString(body.description) } : {}),
        schema: this.renderSchema(schema, depth),
      };
    }
    if (isPlainObject(op.raw.responses)) {
      const responses: Record<string, unknown> = {};
      for (const [status, response] of Object.entries(op.raw.responses)) {
        if (status === '503' || status === '401' || status === '403') continue;
        const resolved = this.resolve(response);
        if (!isPlainObject(resolved)) continue;
        const content = isPlainObject(resolved.content) ? resolved.content : undefined;
        const first = content ? Object.entries(content)[0] : undefined;
        const schema = first && isPlainObject(first[1]) ? first[1].schema : undefined;
        responses[status] = schema
          ? { description: asString(resolved.description), contentType: first?.[0], schema: this.renderSchema(schema, Math.min(depth, 1)) }
          : asString(resolved.description);
      }
      out.responses = responses;
    }
    return out;
  }

  describeSchema(name: string, depth = 2): unknown {
    const schema = this.schemas[name];
    if (!isPlainObject(schema)) return undefined;
    return this.renderSchema(schema, depth, true);
  }

  private resolve(value: unknown): unknown {
    let current = value;
    for (let i = 0; i < 10 && isPlainObject(current) && typeof current.$ref === 'string'; i += 1) {
      const name = current.$ref.split('/').pop() ?? '';
      const ref = current.$ref;
      if (ref.startsWith('#/components/schemas/')) current = this.schemas[name];
      else return current;
    }
    return current;
  }

  private refName(schema: unknown): string | undefined {
    if (!isPlainObject(schema)) return undefined;
    if (typeof schema.$ref === 'string') return schema.$ref.split('/').pop();
    if (Array.isArray(schema.allOf) && schema.allOf.length === 1) return this.refName(schema.allOf[0]);
    return undefined;
  }

  /** One-line type name: string, integer, [string], →BaseItemDto, enum values. */
  private typeName(schema: unknown, depth: number): string {
    if (!isPlainObject(schema)) return 'any';
    const nullable = schema.nullable === true ? '?' : '';
    const ref = this.refName(schema);
    if (ref) {
      const target = this.schemas[ref];
      if (isPlainObject(target) && Array.isArray(target.enum)) return `${ref}${nullable} (${this.enumText(target.enum)})`;
      return `→${ref}${nullable}`;
    }
    if (Array.isArray(schema.enum)) return `${asString(schema.type) || 'enum'}${nullable} (${this.enumText(schema.enum)})`;
    if (schema.type === 'array') return `[${this.typeName(schema.items, depth + 1)}]${nullable}`;
    if (schema.type === 'object' && isPlainObject(schema.additionalProperties)) {
      return `{string: ${this.typeName(schema.additionalProperties, depth + 1)}}${nullable}`;
    }
    const format = asString(schema.format);
    return `${asString(schema.type) || 'object'}${format && format !== 'int32' && format !== 'int64' ? `(${format})` : ''}${nullable}`;
  }

  private enumText(values: unknown[]): string {
    const shown = values.slice(0, 60).map(String).join(' | ');
    return values.length > 60 ? `${shown} | … ${values.length - 60} more` : shown;
  }

  /**
   * Renders a schema compactly: objects become { "Prop*": type } (* = required), nested
   * objects expand up to `depth` levels, deeper ones show as →SchemaName.
   */
  private renderSchema(schema: unknown, depth: number, top = false): unknown {
    if (!isPlainObject(schema)) return 'any';
    const ref = this.refName(schema);
    let target: unknown = schema;
    if (ref) {
      target = this.schemas[ref];
      if (!isPlainObject(target)) return `→${ref}`;
      if (Array.isArray(target.enum)) return this.typeName(schema, 0);
      if (depth <= 0 && !top) return `→${ref}`;
    }
    if (!isPlainObject(target)) return 'any';
    if (target.type === 'array') {
      return [this.renderSchema(target.items, depth, false)];
    }
    if (!isPlainObject(target.properties)) return this.typeName(target, 0);
    const required = new Set(Array.isArray(target.required) ? target.required : []);
    const out: Record<string, unknown> = {};
    if (ref && !top) out['(schema)'] = ref;
    for (const [prop, propSchema] of Object.entries(target.properties)) {
      const key = required.has(prop) ? `${prop}*` : prop;
      const propRef = this.refName(propSchema);
      const propTarget = propRef ? this.schemas[propRef] : propSchema;
      const isObject =
        isPlainObject(propTarget) && isPlainObject(propTarget.properties) && !Array.isArray(propTarget.enum);
      const isObjectArray =
        isPlainObject(propSchema) &&
        propSchema.type === 'array' &&
        (() => {
          const itemRef = this.refName(propSchema.items);
          const item = itemRef ? this.schemas[itemRef] : propSchema.items;
          return isPlainObject(item) && isPlainObject(item.properties);
        })();
      if ((isObject || isObjectArray) && depth > 1) out[key] = this.renderSchema(propSchema, depth - 1, false);
      else out[key] = this.typeName(propSchema, 0);
    }
    return out;
  }
}

function templateMatches(template: string, path: string): boolean {
  const a = template.toLowerCase().split('/');
  const b = path.split('/');
  if (a.length !== b.length) return false;
  return a.every((segment, index) => (segment.startsWith('{') && segment.endsWith('}')) || segment === b[index]);
}
