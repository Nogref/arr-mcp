/**
 * The pieces of Wiki.js's whole API that do not need a connection: turning a
 * path as a model writes it into one this wiki answers, telling a GraphQL
 * query from a mutation, and searching the API's own reference (3.x's
 * OpenAPI document, 2.x's GraphQL schema) for the endpoint that does a thing.
 */

export const HTTP_WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;

const safeDecode = (s: string): string => {
    try {
        return decodeURIComponent(s);
    } catch {
        return s;
    }
};

/**
 * A 3.x API path as it is sent: under `/_api`, `{siteId}` filled in, each
 * segment encoded, `params` and any query written in the path merged. A full
 * URL, `..`, and a placeholder left unfilled are refused, so a call can only
 * reach this wiki's own API.
 */
export function apiPath(raw: string, siteId: string, params: Readonly<Record<string, string | number | boolean>> = {}): string {
    const trimmed = raw.trim();
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        throw new Error('Give the API path, as `/sites/{siteId}/pages/search`, not a full URL: the wiki is the one configured.');
    }
    const at = trimmed.indexOf('?');
    const pathPart = at === -1 ? trimmed : trimmed.slice(0, at);
    const query = at === -1 ? '' : trimmed.slice(at + 1);
    let path = pathPart.replace(/^\/+/, '').replace(/\/+$/, '');
    if (path === '_api') path = '';
    else if (path.startsWith('_api/')) path = path.slice('_api/'.length);
    path = path.replaceAll('{siteId}', siteId);
    const segments = path === '' ? [] : path.split('/');
    if (segments.some(s => s === '' || s === '.' || s === '..')) throw new Error(`"${raw}" is not a path this tool can send: no empty, "." or ".." segments.`);
    const open = /\{([^}]+)\}/.exec(path);
    if (open !== null) throw new Error(`Fill in {${open[1]}} in the path first; only {siteId} is filled in for you.`);
    const qs = new URLSearchParams(query);
    for (const [key, value] of Object.entries(params)) qs.set(key, String(value));
    const search = qs.toString();
    return `/_api/${segments.map(s => encodeURIComponent(safeDecode(s))).join('/')}${search === '' ? '' : `?${search}`}`;
}

/** The kinds of operation a GraphQL document holds, at its top level. */
export function graphqlOperations(document: string): Set<'query' | 'mutation' | 'subscription'> {
    const clean = document
        .replace(/"""[\s\S]*?"""/g, '""')
        .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
        .replace(/#[^\n]*/g, '');
    const found = new Set<'query' | 'mutation' | 'subscription'>();
    let depth = 0;
    let pending: string | undefined;
    for (const token of clean.matchAll(/[{}]|[A-Za-z_][A-Za-z0-9_]*/g)) {
        const t = token[0];
        if (t === '{') {
            if (depth === 0) {
                // A bare `{ … }` is a query; `fragment` is not an operation.
                if (pending === undefined || pending === 'query') found.add('query');
                else if (pending === 'mutation' || pending === 'subscription') found.add(pending);
                pending = undefined;
            }
            depth++;
        } else if (t === '}') {
            depth = Math.max(0, depth - 1);
        } else if (depth === 0 && pending === undefined && ['query', 'mutation', 'subscription', 'fragment'].includes(t)) {
            pending = t;
        }
    }
    return found;
}

// --- 3.x: the OpenAPI document ---

type Json = Record<string, unknown>;
type OpenApi = { paths?: Record<string, Record<string, Json>>; components?: { schemas?: Record<string, unknown> } };

/** One operation, as the reference lists it. */
export type ApiEntry = { method: string; path: string; summary: string; access: string; text: string };

const firstParagraph = (text: string, max: number): string => {
    const para = text.split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ').trim() ?? '';
    return para.length > max ? `${para.slice(0, max - 1)}…` : para;
};

/** Who may call an operation, as its description says: a token scope, a permission, or nobody in particular. */
function accessOf(description: string): string {
    const scope = /Personal access token scope:\*\*\s*`([^`]+)`/.exec(description)?.[1];
    if (scope !== undefined) return `token scope ${scope}`;
    if (description.includes('This API is public')) return 'public';
    const perms = /Required Permissions:\*\*\s*([^\n]+)/.exec(description)?.[1];
    if (perms !== undefined) return `admin API key (${perms.replace(/`/g, '').trim()})`;
    return 'page rules of the caller';
}

/** `$ref`s replaced by what they name, a few levels down: enough to see a body's shape. */
function deref(node: unknown, schemas: Record<string, unknown>, depth = 0): unknown {
    if (Array.isArray(node)) return node.map(n => deref(n, schemas, depth));
    if (node === null || typeof node !== 'object') return node;
    const ref = (node as { $ref?: unknown }).$ref;
    if (typeof ref === 'string') {
        const name = ref.split('/').pop() ?? '';
        return depth >= 4 ? { $ref: name } : deref(schemas[name], schemas, depth + 1);
    }
    return Object.fromEntries(Object.entries(node).filter(([k]) => k !== 'description' || depth === 0).map(([k, v]) => [k, deref(v, schemas, depth)]));
}

const clip = (text: string | undefined, max: number): string =>
    text === undefined ? '(none)' : text.length > max ? `${text.slice(0, max)}… [cut at ${max} characters]` : text;

export function v3Entries(doc: unknown): ApiEntry[] {
    const spec = doc as OpenApi;
    const schemas = spec.components?.schemas ?? {};
    const out: ApiEntry[] = [];
    for (const [path, ops] of Object.entries(spec.paths ?? {})) {
        for (const [method, op] of Object.entries(ops)) {
            if (!['get', 'post', 'put', 'patch', 'delete'].includes(method)) continue;
            const description = typeof op['description'] === 'string' ? op['description'] : '';
            const params = (Array.isArray(op['parameters']) ? (op['parameters'] as Json[]) : [])
                .filter(p => p['name'] !== 'siteId')
                .map(p => `${String(p['name'])}${p['required'] === true ? '' : '?'} (${String(p['in'])})`);
            const body = (op['requestBody'] as { content?: Record<string, { schema?: unknown }> } | undefined)?.content;
            const bodyKind = body === undefined ? '' : Object.keys(body)[0] ?? '';
            out.push({
                method: method.toUpperCase(),
                path,
                summary: firstParagraph(description, 220),
                access: accessOf(description),
                text: [
                    `${method.toUpperCase()} ${path}`,
                    description.trim(),
                    params.length === 0 ? '' : `Parameters: ${params.join(', ')}`,
                    body === undefined
                        ? ''
                        : bodyKind === 'application/json'
                          ? `Body (JSON): ${clip(JSON.stringify(deref(body['application/json']?.schema, schemas)), 6000)}`
                          : `Body: ${bodyKind === '' ? 'the raw bytes' : bodyKind}`,
                    `Answers: ${clip(JSON.stringify(deref((op['responses'] as Json | undefined)?.['200'] ?? (op['responses'] as Json | undefined)?.['201'] ?? {}, schemas)), 2500)}`
                ]
                    .filter(s => s !== '')
                    .join('\n\n')
            });
        }
    }
    return out;
}

/** The entry for `METHOD /path`, with or without `/_api`, `{siteId}` or a filled-in id matching `{param}`. */
export function findEntry(entries: readonly ApiEntry[], method: string, path: string): ApiEntry | undefined {
    const wanted = (path.startsWith('/_api') ? path : `/_api/${path.replace(/^\/+/, '')}`).split('?')[0]?.replace(/\/+$/, '') ?? '';
    const parts = wanted.split('/');
    const candidates = entries.filter(e => e.method === method.toUpperCase());
    const exact = candidates.find(e => e.path === wanted);
    if (exact !== undefined) return exact;
    // A template segment matches any one segment; a literal one only itself, and literals win.
    const scored = candidates
        .map(e => {
            const t = e.path.split('/');
            if (t.length !== parts.length) return undefined;
            let literals = 0;
            for (let i = 0; i < t.length; i++) {
                const seg = t[i] ?? '';
                if (/^\{[^}]+\}$/.test(seg)) continue;
                if (seg !== parts[i]) return undefined;
                literals++;
            }
            return { e, literals };
        })
        .filter((x): x is { e: ApiEntry; literals: number } => x !== undefined)
        .sort((a, b) => b.literals - a.literals);
    return scored[0]?.e;
}

/** Entries ranked by how many of the words they carry, the path counting most. */
export function searchEntries<T extends { name: string; text: string }>(entries: readonly T[], search: string, limit: number): { hits: T[]; total: number } {
    const words = search.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 1);
    if (words.length === 0) return { hits: entries.slice(0, limit), total: entries.length };
    const scored = entries
        .map(e => {
            const name = e.name.toLowerCase();
            const text = e.text.toLowerCase();
            let score = 0;
            for (const w of words) score += (name.includes(w) ? 3 : 0) + (text.includes(w) ? 1 : 0);
            const all = words.every(w => name.includes(w) || text.includes(w));
            return { e, score: score + (all ? 5 : 0) };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score);
    return { hits: scored.slice(0, limit).map(x => x.e), total: scored.length };
}

// --- 2.x: the GraphQL schema ---

type TypeRef = { kind?: string; name?: string | null; ofType?: TypeRef | null };
type Field = { name: string; description?: string | null; args?: { name: string; type: TypeRef }[]; type: TypeRef };
type GqlType = { name: string; kind: string; description?: string | null; fields?: Field[] | null; inputFields?: { name: string; type: TypeRef }[] | null; enumValues?: { name: string }[] | null };
export type GqlSchema = { queryType?: { name: string } | null; mutationType?: { name: string } | null; types: GqlType[] };

const TYPE_REF = 'kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }';

export const INTROSPECTION = `{ __schema { queryType { name } mutationType { name } types { name kind description
  fields { name description args { name type { ${TYPE_REF} } } type { ${TYPE_REF} } }
  inputFields { name type { ${TYPE_REF} } } enumValues { name } } } }`;

function typeName(t: TypeRef | null | undefined): string {
    if (t == null) return '?';
    if (t.kind === 'NON_NULL') return `${typeName(t.ofType)}!`;
    if (t.kind === 'LIST') return `[${typeName(t.ofType)}]`;
    return t.name ?? '?';
}

const baseName = (t: TypeRef | null | undefined): string | undefined => (t == null ? undefined : t.name ?? baseName(t.ofType));

const signature = (f: Field): string =>
    `${f.name}${f.args === undefined || f.args.length === 0 ? '' : `(${f.args.map(a => `${a.name}: ${typeName(a.type)}`).join(', ')})`}: ${typeName(f.type)}`;

/**
 * Every operation 2.x offers, as `query pages.list(…): [PageListItem]`. Its
 * root fields are namespaces (`pages`, `users`, `system`), each a type whose
 * own fields are the operations, so both levels are walked.
 */
export function v2Entries(schema: GqlSchema): { name: string; text: string }[] {
    const types = new Map(schema.types.map(t => [t.name, t]));
    const out: { name: string; text: string }[] = [];
    for (const [kind, root] of [
        ['query', schema.queryType?.name],
        ['mutation', schema.mutationType?.name]
    ] as const) {
        for (const ns of types.get(root ?? '')?.fields ?? []) {
            const inner = types.get(baseName(ns.type) ?? '');
            const fields = inner?.kind === 'OBJECT' && inner.fields != null && !inner.name.startsWith('__') ? inner.fields : undefined;
            if (fields === undefined || (ns.args ?? []).length > 0) {
                out.push({ name: `${kind} ${ns.name}`, text: `${kind} ${signature(ns)}${ns.description == null ? '' : ` # ${ns.description}`}` });
                continue;
            }
            for (const f of fields) {
                out.push({
                    name: `${kind} ${ns.name}.${f.name}`,
                    text: `${kind} ${ns.name}.${signature(f)}${f.description == null ? '' : ` # ${f.description}`}`
                });
            }
        }
    }
    return out;
}

/** One type in full: its fields, input fields or enum values. */
export function v2Type(schema: GqlSchema, name: string): string | undefined {
    const t = schema.types.find(x => x.name === name);
    if (t === undefined) return undefined;
    const lines = [`${t.kind.toLowerCase()} ${t.name}${t.description == null ? '' : ` # ${t.description}`}`];
    for (const f of t.fields ?? []) lines.push(`  ${signature(f)}`);
    for (const f of t.inputFields ?? []) lines.push(`  ${f.name}: ${typeName(f.type)}`);
    for (const v of t.enumValues ?? []) lines.push(`  ${v.name}`);
    return lines.join('\n');
}
