import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { READ_ONLY, toolInput } from '../core/shape.ts';
import type { ServiceAdapter } from '../services/types.ts';
import { WikijsAdapter, type ApiAnswer } from '../services/wikijs.ts';
import { HTTP_WRITE_METHODS, graphqlOperations } from '../services/wikijsApi.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * The whole Wiki.js API, for what the page tools do not cover: users, groups,
 * assets, comments, navigation, history, settings. One read tool and one write
 * tool rather than a tool per endpoint, because 3.x alone has more than three
 * hundred, and a model picks worse from a long list than it searches a
 * reference. `reference` searches the API's own description of itself, so
 * what is callable is whatever this wiki's version offers.
 *
 * Writes are destructive tier whatever they do: an arbitrary call can delete
 * a user or change how the wiki signs people in, and the preview says which
 * endpoint it is and what Wiki.js documents it to do.
 */

const fence = (value: string, field: string, maxLength?: number): string =>
    fenceText(value, { service: 'wikijs', field }, maxLength === undefined ? {} : { maxLength });

const clip = (text: string, max: number): { text: string; cut: boolean } =>
    text.length > max ? { text: text.slice(0, max), cut: true } : { text, cut: false };

function wiki(adapters: readonly ServiceAdapter[]): WikijsAdapter {
    const found = adapters.find((a): a is WikijsAdapter => a instanceof WikijsAdapter);
    if (found === undefined) {
        throw new ServiceError('NotFound', 'wikijs', 'Wiki.js is not configured', { remedy: 'Add Wiki.js on the arr-mcp Configuration page.' });
    }
    return found;
}

/** A response a model can read: pretty JSON when it is JSON, said to be binary when it is not text. */
export function readable(text: string): string {
    if (text === '') return '(empty)';
    try {
        return JSON.stringify(JSON.parse(text), null, 1);
    } catch {
        const odd = [...text.slice(0, 2000)].filter(c => c === '�' || (c < ' ' && c !== '\n' && c !== '\r' && c !== '\t')).length;
        return odd > 20 ? `(binary content, ${text.length} characters)` : text;
    }
}

/** The first refusal a 2.x GraphQL answer carries: an `errors` entry, or a `responseResult` that did not succeed. */
export function graphqlFailure(text: string): string | undefined {
    let body: unknown;
    try {
        body = JSON.parse(text);
    } catch {
        return undefined;
    }
    const errors = (body as { errors?: { message?: unknown }[] } | null)?.errors;
    if (Array.isArray(errors) && errors.length > 0) return String(errors[0]?.message ?? 'GraphQL error');
    const walk = (node: unknown): string | undefined => {
        if (node === null || typeof node !== 'object') return undefined;
        const rr = (node as { responseResult?: { succeeded?: unknown; message?: unknown } }).responseResult;
        if (rr !== undefined && rr.succeeded === false) return String(rr.message ?? 'refused');
        for (const v of Object.values(node)) {
            const hit = walk(v);
            if (hit !== undefined) return hit;
        }
        return undefined;
    };
    return walk(body);
}

const ParamsSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean()]));

// --- wiki_api ---

const WikiApiInput = toolInput({
    reference: z
        .string()
        .min(1)
        .max(300)
        .optional()
        .describe('Find an endpoint: words, `METHOD /path` for one Wiki.js 3 endpoint in full, or a Wiki.js 2 GraphQL type name.'),
    path: z.string().min(1).max(2048).optional().describe('Wiki.js 3: a GET path under /_api, as `/sites/{siteId}/pages/search`; {siteId} is filled in.'),
    params: ParamsSchema.optional().describe('Wiki.js 3: query string parameters.'),
    graphql: z.string().min(1).max(20_000).optional().describe('Wiki.js 2: a GraphQL query (mutations go to wiki_api_write).'),
    variables: z.record(z.string(), z.unknown()).optional().describe('Wiki.js 2: the query variables.'),
    limit: z.number().int().min(1).max(40).default(12).describe('With `reference`: how many endpoints to list.'),
    max_chars: z.number().int().min(500).max(100_000).default(20_000).describe('How much of the answer to return.')
});

const WikiApiOutput = z.looseObject({ generation: z.number().int() });

export function registerWikiApi(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'wiki_api',
        {
            title: 'The Wiki.js API',
            annotations: READ_ONLY,
            description:
                "Reads any part of the Wiki.js API the page tools do not cover: users, groups, assets, comments, navigation, page history, settings. `reference` searches this wiki's own API reference (Wiki.js 3's REST endpoints, Wiki.js 2's GraphQL schema) for the endpoint that does a thing; then `path` (Wiki.js 3, a GET) or `graphql` (Wiki.js 2, a query) calls it. Changes go through wiki_api_write. Answers are fenced as untrusted data. Field reference: arr://docs/wiki_api.",
            inputSchema: WikiApiInput,
            outputSchema: WikiApiOutput
        },
        async ({ reference, path, params, graphql, variables, limit, max_chars }) => {
            const w = wiki(adapters);
            const modes = [reference, path, graphql].filter(m => m !== undefined).length;
            if (modes !== 1) throw new Error('Send exactly one of `reference` (to find an endpoint), `path` (Wiki.js 3) or `graphql` (Wiki.js 2).');
            const generation = await w.generation();

            if (reference !== undefined) {
                const found = await w.apiReference(reference, limit);
                const body = found.exact ?? found.lines.join('\n');
                const { text, cut } = clip(body, max_chars);
                const how =
                    generation === 3
                        ? 'Call a GET with `path`; send any other method with wiki_api_write. Access in brackets says what the call needs: a token scope, the admin API key, or the page rules of the token\'s user.'
                        : 'Call a query with `graphql`; send a mutation with wiki_api_write. Pass a type name as `reference` to see its fields.';
                const summary =
                    found.exact !== undefined
                        ? `Wiki.js ${generation} reference for "${reference}".`
                        : `${found.lines.length} of ${found.total} Wiki.js ${generation} operation(s) matching "${reference}". ${how}`;
                const fenced = text === '' ? '' : fence(text, 'reference', text.length * 6 + 16);
                return {
                    content: [{ type: 'text', text: `${summary}\n${fenced}` }],
                    structuredContent: { generation, total: found.total, reference: fenced, truncated: cut }
                };
            }

            let answer: ApiAnswer;
            if (path !== undefined) {
                if (generation !== 3) throw new Error('Wiki.js 2 has no REST API: send `graphql` instead, and use `reference` to find the query.');
                answer = await w.apiSend('GET', await w.apiPathOf(path, params ?? {}));
            } else {
                if (generation !== 2) throw new Error('Wiki.js 3 has no GraphQL API: send `path` instead, and use `reference` to find it.');
                const ops = graphqlOperations(graphql as string);
                if (ops.has('mutation') || ops.has('subscription') || !ops.has('query')) {
                    throw new Error('`graphql` here must be a query. A mutation changes the wiki: send it with wiki_api_write.');
                }
                answer = await w.apiGraphql(graphql as string, variables ?? {});
            }
            const full = readable(answer.text);
            const { text, cut } = clip(full, max_chars);
            const fenced = fence(text, 'response', text.length * 6 + 16);
            const via = answer.via === 'admin key' ? ' through the admin API key' : '';
            return {
                content: [{ type: 'text', text: `${answer.request}${via}: ${full.length} characters${cut ? `, the first ${max_chars} shown` : ''}.\n${fenced}` }],
                structuredContent: { generation, request: answer.request, via: answer.via, response: fenced, length: full.length, truncated: cut }
            };
        }
    );
}

// --- wiki_api_write ---

const MAX_UPLOAD = 25 * 1024 * 1024;

const TYPES: Record<string, string> = {
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    zip: 'application/zip',
    mp4: 'video/mp4'
};

const typeOf = (name: string): string | undefined => TYPES[name.split('.').pop()?.toLowerCase() ?? ''];

/** A file named by URL, fetched when the upload is confirmed, never at the preview. */
async function download(url: string): Promise<{ bytes: Uint8Array; contentType: string | undefined }> {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('`upload.url` must be an http or https address.');
    const res = await fetch(u, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new ServiceError('UpstreamError', 'wikijs', `downloading ${u.origin}${u.pathname} answered HTTP ${res.status}`);
    if (Number(res.headers.get('content-length') ?? '0') > MAX_UPLOAD) throw new Error(`The file is over ${MAX_UPLOAD / 1024 / 1024} MB.`);
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.length > MAX_UPLOAD) throw new Error(`The file is over ${MAX_UPLOAD / 1024 / 1024} MB.`);
    return { bytes, contentType: res.headers.get('content-type')?.split(';')[0]?.trim() || undefined };
}

const WikiApiWriteInput = z.object({
    method: z.enum(HTTP_WRITE_METHODS).optional().describe('Wiki.js 3: the method.'),
    path: z.string().min(1).max(2048).optional().describe('Wiki.js 3: the path under /_api; {siteId} is filled in.'),
    params: ParamsSchema.optional().describe('Wiki.js 3: query string parameters.'),
    body: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe('Wiki.js 3: the JSON body.'),
    graphql: z.string().min(1).max(20_000).optional().describe('Wiki.js 2: a GraphQL mutation.'),
    variables: z.record(z.string(), z.unknown()).optional().describe('Wiki.js 2: the mutation variables.'),
    upload: z
        .object({
            file_name: z.string().min(1).max(255).describe('The name to store it under, with its extension.'),
            base64: z.string().min(1).optional().describe('The file itself, base64.'),
            url: z.string().min(1).max(2048).optional().describe('An http(s) address to download it from instead, when you confirm.'),
            content_type: z.string().min(3).max(100).optional().describe('Its type; taken from the extension or the download when left out.'),
            folder: z.string().max(2048).optional().describe('Wiki.js 3: a folder path, created when missing. Wiki.js 2: an asset folder id; 0 is the root.')
        })
        .optional()
        .describe('A file for the wiki\'s assets, to link from pages.')
});

type WriteArgs = z.infer<typeof WikiApiWriteInput>;

type WriteBound =
    | { kind: 'rest'; method: string; path: string; body?: unknown }
    | { kind: 'graphql'; query: string; variables: Record<string, unknown> }
    | { kind: 'upload'; fileName: string; base64?: string; url?: string; contentType?: string; folder?: string };

/** Whether a 3.x page write sends new text without the HTML that shows it. */
const textWithoutRender = (method: string, path: string, body: unknown): boolean =>
    (method === 'PATCH' || method === 'POST') &&
    /\/pages(\/[0-9a-f-]{36})?$/.test(path.split('?')[0] ?? '') &&
    body !== null &&
    typeof body === 'object' &&
    'content' in body &&
    !('render' in body);

export async function planApiWrite(w: WikijsAdapter, args: WriteArgs): Promise<WritePlan<WriteBound>> {
    const generation = await w.generation();
    const rest = args.method !== undefined || args.path !== undefined || args.body !== undefined || args.params !== undefined;
    const gql = args.graphql !== undefined || args.variables !== undefined;
    const modes = [rest, gql, args.upload !== undefined].filter(Boolean).length;
    if (modes !== 1) throw new Error('Send one of: `method` and `path` (Wiki.js 3), `graphql` (Wiki.js 2), or `upload`.');

    if (args.upload !== undefined) {
        const u = args.upload;
        if ((u.base64 === undefined) === (u.url === undefined)) throw new Error('`upload` needs exactly one of `base64` or `url`.');
        let size = '';
        if (u.base64 !== undefined) {
            const bytes = Buffer.from(u.base64, 'base64');
            if (bytes.length === 0) throw new Error('`upload.base64` decodes to nothing.');
            if (bytes.length > MAX_UPLOAD) throw new Error(`The file is over ${MAX_UPLOAD / 1024 / 1024} MB.`);
            size = `${bytes.length.toLocaleString('en-US')} bytes`;
        } else {
            const parsed = URL.canParse(u.url as string) ? new URL(u.url as string) : undefined;
            if (parsed === undefined || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) throw new Error('`upload.url` must be an http or https address.');
        }
        const where = u.folder === undefined || u.folder === '' || u.folder === '0' ? 'the root of the assets' : generation === 3 ? `the folder ${u.folder}` : `asset folder ${u.folder}`;
        return {
            target: `wikijs:asset:${u.folder ?? ''}/${u.file_name}`,
            summary: `Upload ${fence(u.file_name, 'file_name')} to ${where} in Wiki.js ${generation}.`,
            effects: [
                u.base64 !== undefined ? `The file: ${size}, ${u.content_type ?? typeOf(u.file_name) ?? 'application/octet-stream'}.` : `arr-mcp downloads ${fence(u.url as string, 'url')} when this is confirmed, up to ${MAX_UPLOAD / 1024 / 1024} MB.`,
                generation === 3
                    ? "A file already at that name is handled by the site's upload conflict setting: replaced in place by default."
                    : 'A file already at that name in that folder is replaced.'
            ],
            args: {
                kind: 'upload',
                fileName: u.file_name,
                ...(u.base64 === undefined ? {} : { base64: u.base64 }),
                ...(u.url === undefined ? {} : { url: u.url }),
                ...(u.content_type === undefined ? {} : { contentType: u.content_type }),
                ...(u.folder === undefined ? {} : { folder: u.folder })
            }
        };
    }

    if (gql) {
        if (generation !== 2) throw new Error('Wiki.js 3 has no GraphQL API: send `method` and `path`, and find them with wiki_api `reference`.');
        if (args.graphql === undefined) throw new Error('`variables` go with a `graphql` mutation.');
        const ops = graphqlOperations(args.graphql);
        if (!ops.has('mutation') || ops.has('query') || ops.has('subscription')) {
            throw new Error('`graphql` here must be a mutation. A query only reads: send it with wiki_api.');
        }
        return {
            target: `wikijs:graphql:${args.graphql.replace(/\s+/g, ' ').slice(0, 120)}`,
            summary: 'Run a GraphQL mutation on Wiki.js 2.',
            effects: [
                `The mutation: ${fence(args.graphql, 'graphql', 3000)}`,
                ...(args.variables === undefined ? [] : [`Variables: ${fence(JSON.stringify(args.variables), 'variables', 3000)}`]),
                'What it does is what Wiki.js 2 does for that mutation; wiki_api `reference` describes its arguments.'
            ],
            args: { kind: 'graphql', query: args.graphql, variables: args.variables ?? {} }
        };
    }

    if (generation !== 3) throw new Error('Wiki.js 2 has no REST API: send a `graphql` mutation, and find it with wiki_api `reference`.');
    if (args.method === undefined || args.path === undefined) throw new Error('A Wiki.js 3 call needs both `method` and `path`.');
    if (args.method === 'DELETE' && args.body !== undefined) throw new Error('A DELETE takes no `body`.');
    const path = await w.apiPathOf(args.path, args.params ?? {});
    const entry = await w.apiEntry(args.method, path);
    const effects = [
        entry === undefined
            ? `This wiki's API reference lists no ${args.method} ${path.split('?')[0]}; it is sent as given.`
            : `What Wiki.js documents it to do: ${fence(entry.summary, 'reference')} Needs: ${entry.access}.`,
        ...(args.body === undefined ? [] : [`Body: ${fence(JSON.stringify(args.body), 'body', 3000)}`]),
        w.hasAdminKey
            ? 'Sent with the personal access token, and with the admin API key if the token is refused.'
            : 'Sent with the personal access token. An admin route it is refused on needs an admin API key in the Wiki.js settings in arr-mcp.'
    ];
    if (textWithoutRender(args.method, path, args.body)) {
        effects.unshift('This sends page `content` without `render`, so readers keep seeing the old text. save_wiki_page renders it for you.');
    }
    return {
        target: `wikijs:api:${args.method} ${path.split('?')[0]}`,
        summary: `Send ${args.method} ${path} to Wiki.js 3.`,
        effects,
        args: { kind: 'rest', method: args.method, path, ...(args.body === undefined ? {} : { body: args.body }) }
    };
}

export async function applyApiWrite(w: WikijsAdapter, bound: WriteBound): Promise<{ request: string; via: string; response: string }> {
    let answer: ApiAnswer;
    if (bound.kind === 'upload') {
        const file =
            bound.base64 !== undefined
                ? { bytes: new Uint8Array(Buffer.from(bound.base64, 'base64')), contentType: undefined }
                : await download(bound.url as string);
        const contentType = bound.contentType ?? file.contentType ?? typeOf(bound.fileName) ?? 'application/octet-stream';
        answer = await w.uploadAsset({ name: bound.fileName, bytes: file.bytes, contentType }, bound.folder);
    } else if (bound.kind === 'graphql') {
        answer = await w.apiGraphql(bound.query, bound.variables);
        const failure = graphqlFailure(answer.text);
        if (failure !== undefined) throw new ServiceError('UpstreamError', 'wikijs', `Wiki.js refused the mutation: ${fence(failure, 'message')}`);
    } else {
        answer = await w.apiSend(bound.method, bound.path, bound.body === undefined ? undefined : { json: bound.body });
    }
    const { text } = clip(readable(answer.text), 8000);
    return { request: answer.request, via: answer.via, response: fence(text, 'response', text.length * 6 + 16) };
}

export function registerWikiApiWrite(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'wiki_api_write',
        title: 'Change Wiki.js through its API',
        description:
            "Changes anything the Wiki.js API can, for what save_wiki_page and delete_wiki_page do not cover: users, groups, comments, navigation, restoring a version, settings. Find the endpoint with wiki_api `reference`, then send `method`, `path` and `body` (Wiki.js 3) or a `graphql` mutation (Wiki.js 2). `upload` puts a file in the wiki's assets, from base64 or a URL. Destructive tier, since a call can delete or reconfigure anything its credential may. Previews the endpoint and what Wiki.js documents it to do; confirm to send. Field reference: arr://docs/wiki_api_write.",
        inputSchema: WikiApiWriteInput,
        service: 'wikijs',
        operation: 'wiki_api_write',
        tier: 'destructive',

        async plan(args) {
            return planApiWrite(wiki(adapters), args);
        },

        async apply(plan) {
            return applyApiWrite(wiki(adapters), plan.args as WriteBound);
        },

        applied(outcome, plan) {
            const o = outcome as { via?: string; response?: string } | undefined;
            const via = o?.via === 'admin key' ? ' through the admin API key' : '';
            return `Applied. ${plan.summary} Wiki.js answered${via}: ${o?.response ?? '(nothing)'}`;
        }
    });
}
