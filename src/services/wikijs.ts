import MarkdownIt from 'markdown-it';
import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { apiKeyHeader, noAuth } from '../core/auth.ts';
import { cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { ServiceHttp } from '../core/http.ts';
import { logger } from '../core/logger.ts';
import { diagnoseConnection, type ConnectionDiagnosis, type ServiceAdapter } from './types.ts';
import { INTROSPECTION, apiPath, findEntry, v2Entries, v2Type, v3Entries, searchEntries, type ApiEntry, type GqlSchema } from './wikijsApi.ts';

/**
 * Wiki.js, 2.x and 3.x, behind one adapter.
 *
 * The two are different programs to talk to. 2.x answers GraphQL at `/graphql`
 * and takes an API key made under Administration → API Access. 3.0 (November
 * 2026) is a rewrite: REST under `/_api`, pages addressed by UUID within a
 * site, and writes that need a personal access token, because an API key acts
 * for groups and 3.x refuses to save a page without a user to save it as.
 * Which one is answering is read off the server, once, and every call routes on
 * it, so an upgrade from 2 to 3 needs a new credential and nothing else.
 *
 * Three behaviours found live, each of which this adapter exists to absorb:
 *
 * - 2.x `pages.update` given only some fields fails with a TypeError *after*
 *   writing the content, and the page comes out unpublished. Every update here
 *   therefore reads the page and sends every field back.
 * - 2.x answers a wrong or missing key as a guest, so a read that works proves
 *   nothing. The connection test asks for the key's own profile, which a guest
 *   does not have.
 * - 3.x renders Markdown in the browser. A page saved over the API without
 *   `render` HTML shows its old render, or nothing, and is not searchable by
 *   its text. This adapter renders the Markdown itself with markdown-it (what
 *   the 3.x editor uses), and then asks the server to re-render it, which a
 *   wiki with its Puppeteer extension does and one without answers 503 to.
 */

type WikiGeneration = 2 | 3;

type WikiPageSummary = {
    /** A whole number on 2.x, a UUID on 3.x; always a string here. */
    id: string;
    path: string;
    locale: string;
    title: string;
    description?: string;
    tags?: string[];
    updatedAt?: string;
    /** The matched text, on 3.x, with the terms in `<b>`. */
    excerpt?: string;
};

export type WikiPage = {
    id: string;
    path: string;
    locale: string;
    title: string;
    description: string;
    tags: string[];
    /** `markdown`, `ckeditor`, `code`, … on 2.x; `markdown`, `visual`, `asciidoc`, … on 3.x. */
    editor: string;
    contentType?: string;
    content: string;
    published: boolean;
    createdAt?: string;
    updatedAt?: string;
    author?: string;
};

type WikiSearch = { pages: WikiPageSummary[]; total: number; notes: string[] };

type WikiSearchQuery = {
    query?: string;
    /** A path prefix, without a leading slash. */
    path?: string;
    tags?: string[];
    locale?: string;
    limit: number;
    offset: number;
};

type WikiPageInput = {
    path: string;
    locale?: string;
    title: string;
    content: string;
    description?: string;
    tags?: string[];
    published?: boolean;
};

export type WikiPagePatch = {
    title?: string;
    content?: string;
    description?: string;
    tags?: string[];
    published?: boolean;
};

type WikiWriteResult = { id: string; path: string; locale: string; title: string; notes: string[] };

export type WikiRef = { id: string } | { path: string; locale?: string };

const REMEDY =
    'On Wiki.js 2, turn the API on under Administration → API Access and create a key there with full access. ' +
    'On Wiki.js 3, turn the API on under Administration → API, then create a personal access token from your profile ' +
    '(Profile → Personal Access Tokens) with the pages:write scope, and the other write scopes for the rest of the API; ' +
    'a 3.x API key cannot save pages.';

const ADMIN_REMEDY = 'The admin API key was refused. Create one under Administration → API in Wiki.js 3, for a group holding the permissions the call needs.';

/** What a call through the whole API answered, and which credential it went with. */
export type ApiAnswer = { request: string; via: 'token' | 'admin key' | 'none'; text: string };

/** The editors whose source is Markdown on 3.x, and so the only ones arr-mcp can render. */
const MARKDOWN_EDITORS = new Set(['markdown', 'visual']);

/** 3.x search answers at most this many per request. */
const V3_PAGE_SIZE = 100;
/** How many pages a 2.x listing reads before filtering, which it has to do itself. */
const V2_LIST_LIMIT = 5000;

const markdown = new MarkdownIt({ html: true, linkify: true });

/** What 3.x renders a Markdown source to, near enough: the server sanitises and anchors it either way. */
export const renderMarkdown = (source: string): string => markdown.render(source);

/**
 * The hash 3.x addresses a page by (`generatePathHash` in its
 * `helpers/common.ts`, cyrb53). Ported rather than avoided: it is the only
 * keyless way to open a page by its path.
 */
export function pathHash(path: string, seed = 0): string {
    let h1 = 0xdeadbeef ^ seed;
    let h2 = 0x41c6ce57 ^ seed;
    for (let i = 0; i < path.length; i++) {
        const ch = path.charCodeAt(i);
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
    h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
    h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16);
}

/**
 * A page path as Wiki.js stores it: no leading or trailing slash. A pasted URL
 * is reduced to its path, and `home` stands in for the root, as both versions
 * do themselves.
 */
export function normalizePath(raw: string): string {
    let path = raw.trim();
    if (/^https?:\/\//i.test(path)) {
        try {
            path = decodeURIComponent(new URL(path).pathname);
        } catch {
            // Not a URL after all; treated as a path below.
        }
    }
    path = path.replace(/^\/+|\/+$/g, '');
    return path === '' ? 'home' : path;
}

/** 3.x answers a refusal as `{ ok: false, message }`. */
const errorMessage = (body: unknown): string | undefined => {
    const m = (body as { message?: unknown } | null)?.message;
    return typeof m === 'string' && m !== '' ? m : undefined;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

type Gql<T> = { data?: T; errors?: { message?: string; extensions?: { exception?: { code?: number } } }[] };
type ResponseResult = { succeeded?: boolean; errorCode?: number; slug?: string; message?: string };

type V2Page = {
    id?: number;
    path?: string;
    locale?: string;
    title?: string;
    description?: string;
    content?: string;
    contentType?: string;
    editor?: string;
    isPublished?: boolean;
    isPrivate?: boolean;
    tags?: ({ tag?: string } | string)[];
    createdAt?: string;
    updatedAt?: string;
    authorName?: string;
    scriptCss?: string;
    scriptJs?: string;
    publishStartDate?: string;
    publishEndDate?: string;
};

type V3Page = {
    id?: string;
    path?: string;
    locale?: string;
    title?: string;
    description?: string | null;
    content?: string;
    contentType?: string;
    editor?: string;
    publishState?: string;
    tags?: string[];
    createdAt?: string;
    updatedAt?: string;
    authorName?: string;
    isLocked?: boolean;
    highlight?: string | null;
};

const V2_PAGE_FIELDS =
    'id path locale title description content contentType editor isPublished isPrivate tags { tag } createdAt updatedAt authorName scriptCss scriptJs publishStartDate publishEndDate';

export class WikijsAdapter implements ServiceAdapter {
    readonly type: ServiceId = 'wikijs';
    readonly id = 'wikijs';
    readonly #http: ServiceHttp;
    /**
     * For the two public routes this reads, the site and the version. Sent
     * without the credential: 3.x refuses a personal access token on
     * `/_api/json`, and a wrong token on the site route would read as 2.x.
     */
    readonly #public: ServiceHttp;
    /** 3.x only, and optional: an API key for the admin routes a personal access token is refused on. */
    readonly #admin: ServiceHttp | undefined;
    readonly #host: string;

    /** Which Wiki.js answers, and on 3.x the site this URL serves. Kept for an hour: neither changes without a restart. */
    readonly #detect = cached(
        3_600_000,
        async (): Promise<{ generation: WikiGeneration; siteId?: string }> => {
            try {
                const site = await this.#public.get<unknown>(`/_api/sites/${encodeURIComponent(this.#host)}`, { retry: false });
                const id = (site as { id?: unknown } | null)?.id;
                if (typeof id === 'string' && UUID.test(id)) return { generation: 3, siteId: id };
            } catch (err) {
                // 2.x answers this path with its own HTML page, which is not JSON,
                // or with a 404. An outage is not a version, so that one is passed on.
                if (err instanceof ServiceError && (err.kind === 'Unreachable' || err.kind === 'Timeout')) throw err;
            }
            return { generation: 2 };
        }
    );

    /** 3.x reports its version only in its OpenAPI document (half a megabyte), so it is read rarely. */
    readonly #v3Version = cached(3_600_000, async () => {
        const doc = await this.#public.get<{ info?: { version?: unknown } }>('/_api/json');
        const version = doc.info?.version;
        if (typeof version !== 'string') throw new ServiceError('UpstreamError', this.id, 'Wiki.js did not report its version');
        return version;
    });

    /** 2.x's default locale; `en` when the key may not read it. */
    readonly #v2Locale = cached(3_600_000, async () => {
        try {
            const data = await this.#gql<{ localization?: { config?: { locale?: string } } }>('{ localization { config { locale } } }');
            return optStr(data.localization?.config?.locale) ?? 'en';
        } catch {
            return 'en';
        }
    });

    constructor(config: ConfigByService['wikijs'], fetchImpl: typeof fetch = fetch) {
        this.#host = new URL(config.url).hostname;
        this.#http = new ServiceHttp(
            this.id,
            config,
            { ...apiKeyHeader('Authorization', `Bearer ${config.api_key}`), remedy: REMEDY },
            fetchImpl,
            { errorMessage }
        );
        this.#public = new ServiceHttp(this.id, config, noAuth, fetchImpl, { errorMessage });
        this.#admin =
            config.admin_api_key === undefined
                ? undefined
                : new ServiceHttp(this.id, config, { ...apiKeyHeader('Authorization', `Bearer ${config.admin_api_key}`), remedy: ADMIN_REMEDY }, fetchImpl, {
                      errorMessage
                  });
    }

    get hasAdminKey(): boolean {
        return this.#admin !== undefined;
    }

    async generation(): Promise<WikiGeneration> {
        return (await this.#detect()).generation;
    }

    async getVersion(): Promise<string> {
        if ((await this.generation()) === 3) return this.#v3Version();
        // Needs a key that may manage the system; one that may not still works for pages.
        const data = await this.#gql<{ system?: { info?: { currentVersion?: string } } }>('{ system { info { currentVersion } } }');
        const version = data.system?.info?.currentVersion;
        if (typeof version !== 'string') throw new ServiceError('UpstreamError', this.id, 'Wiki.js did not report its version');
        return version;
    }

    async testConnection(): Promise<ConnectionDiagnosis> {
        this.#detect.clear();
        return diagnoseConnection(this.id, this.type, async () => {
            const { generation, siteId } = await this.#detect();
            if (generation === 3) {
                // A credential that is wrong, expired or revoked is a 401 on 3.x,
                // and so is an API that is switched off.
                await this.#http.get(`/_api/sites/${siteId}/pages/search?limit=1`);
                return this.#v3Version().catch(() => undefined);
            }
            // A guest can read pages on 2.x, so only the key's own profile proves it.
            await this.#gql('{ users { profile { id } } }');
            return this.getVersion().catch(() => undefined);
        });
    }

    // --- reads ---

    async search(q: WikiSearchQuery): Promise<WikiSearch> {
        const { generation, siteId } = await this.#detect();
        return generation === 3 ? this.#searchV3(siteId as string, q) : this.#searchV2(q);
    }

    async getPage(ref: WikiRef): Promise<WikiPage> {
        const { generation, siteId } = await this.#detect();
        return generation === 3 ? this.#pageV3(siteId as string, ref) : this.#pageV2(ref);
    }

    /** The tags in use, most used first where the version says how often. */
    async listTags(): Promise<string[]> {
        const { generation, siteId } = await this.#detect();
        if (generation === 3) {
            const rows = await this.#http.get<{ tag?: string; usageCount?: number }[]>(`/_api/sites/${siteId}/tags`);
            return rows
                .slice()
                .sort((a, b) => (b.usageCount ?? 0) - (a.usageCount ?? 0))
                .map(r => str(r.tag))
                .filter(t => t !== '');
        }
        const data = await this.#gql<{ pages?: { tags?: { tag?: string }[] } }>('{ pages { tags { tag } } }');
        return (data.pages?.tags ?? []).map(t => str(t.tag)).filter(t => t !== '');
    }

    // --- writes ---

    async createPage(input: WikiPageInput): Promise<WikiWriteResult> {
        const { generation, siteId } = await this.#detect();
        const path = normalizePath(input.path);
        if (generation === 3) {
            const body = {
                path,
                title: input.title,
                description: input.description ?? '',
                editor: 'markdown',
                content: input.content,
                render: renderMarkdown(input.content),
                tags: input.tags ?? [],
                publishState: input.published === false ? 'draft' : 'published',
                ...(input.locale === undefined ? {} : { locale: input.locale })
            };
            const res = await this.#http.post<{ page?: V3Page }>(`/_api/sites/${siteId}/pages`, body);
            const page = res.page ?? {};
            const notes = await this.#rerender(siteId as string, str(page.id));
            return { id: str(page.id), path: str(page.path) || path, locale: str(page.locale), title: str(page.title) || input.title, notes };
        }
        const locale = input.locale ?? (await this.#v2Locale());
        const data = await this.#gql<{ pages?: { create?: { responseResult?: ResponseResult; page?: { id?: number; path?: string; title?: string } } } }>(
            `mutation($content:String!,$description:String!,$editor:String!,$isPublished:Boolean!,$isPrivate:Boolean!,$locale:String!,$path:String!,$tags:[String]!,$title:String!){
              pages { create(content:$content, description:$description, editor:$editor, isPublished:$isPublished, isPrivate:$isPrivate, locale:$locale, path:$path, tags:$tags, title:$title) {
                responseResult { succeeded errorCode slug message } page { id path title } } } }`,
            {
                content: input.content,
                description: input.description ?? '',
                editor: 'markdown',
                isPublished: input.published !== false,
                isPrivate: false,
                locale,
                path,
                tags: input.tags ?? [],
                title: input.title
            }
        );
        const created = data.pages?.create;
        this.#assertSucceeded(created?.responseResult, 'create the page');
        return { id: String(created?.page?.id ?? ''), path: str(created?.page?.path) || path, locale, title: input.title, notes: [] };
    }

    async updatePage(id: string, patch: WikiPagePatch): Promise<WikiWriteResult> {
        const { generation, siteId } = await this.#detect();
        if (generation === 3) {
            const current = await this.#pageV3(siteId as string, { id });
            if (patch.content !== undefined && !MARKDOWN_EDITORS.has(current.editor)) {
                throw new ServiceError('UpstreamError', this.id, `this page is written in the ${current.editor} editor, whose source arr-mcp cannot render`, {
                    remedy: 'Edit its text in Wiki.js itself; its title, description, tags and published state can still be changed here.'
                });
            }
            const body: Record<string, unknown> = {
                ...(patch.title === undefined ? {} : { title: patch.title }),
                ...(patch.description === undefined ? {} : { description: patch.description }),
                ...(patch.tags === undefined ? {} : { tags: patch.tags }),
                ...(patch.published === undefined ? {} : { publishState: patch.published ? 'published' : 'draft' }),
                ...(patch.content === undefined ? {} : { content: patch.content, render: renderMarkdown(patch.content) })
            };
            const res = await this.#http.patchJson<{ page?: V3Page }>(`/_api/sites/${siteId}/pages/${id}`, body);
            const page = res.page ?? {};
            const notes = patch.content === undefined ? [] : await this.#rerender(siteId as string, id);
            return { id, path: str(page.path) || current.path, locale: str(page.locale) || current.locale, title: str(page.title) || current.title, notes };
        }
        // Every field, every time: see the class comment.
        const current = await this.#v2Raw(Number(id));
        const merged = {
            id: Number(id),
            content: patch.content ?? str(current.content),
            description: patch.description ?? str(current.description),
            editor: str(current.editor) || 'markdown',
            isPrivate: current.isPrivate === true,
            isPublished: patch.published ?? current.isPublished !== false,
            locale: str(current.locale),
            path: str(current.path),
            tags: patch.tags ?? tagsOf(current.tags),
            title: patch.title ?? str(current.title),
            scriptCss: str(current.scriptCss),
            scriptJs: str(current.scriptJs),
            publishStartDate: str(current.publishStartDate),
            publishEndDate: str(current.publishEndDate)
        };
        const data = await this.#gql<{ pages?: { update?: { responseResult?: ResponseResult } } }>(
            `mutation($id:Int!,$content:String!,$description:String!,$editor:String!,$isPrivate:Boolean!,$isPublished:Boolean!,$locale:String!,$path:String!,$tags:[String]!,$title:String!,$scriptCss:String,$scriptJs:String,$publishStartDate:Date,$publishEndDate:Date){
              pages { update(id:$id, content:$content, description:$description, editor:$editor, isPrivate:$isPrivate, isPublished:$isPublished, locale:$locale, path:$path, tags:$tags, title:$title, scriptCss:$scriptCss, scriptJs:$scriptJs, publishStartDate:$publishStartDate, publishEndDate:$publishEndDate) {
                responseResult { succeeded errorCode slug message } } } }`,
            merged
        );
        this.#assertSucceeded(data.pages?.update?.responseResult, 'update the page');
        return { id, path: merged.path, locale: merged.locale, title: merged.title, notes: [] };
    }

    async deletePage(id: string): Promise<void> {
        const { generation, siteId } = await this.#detect();
        if (generation === 3) {
            await this.#http.delete(`/_api/sites/${siteId}/pages/${id}`);
            return;
        }
        const data = await this.#gql<{ pages?: { delete?: { responseResult?: ResponseResult } } }>(
            'mutation($id:Int!){ pages { delete(id:$id) { responseResult { succeeded errorCode slug message } } } }',
            { id: Number(id) }
        );
        this.#assertSucceeded(data.pages?.delete?.responseResult, 'delete the page');
    }

    /**
     * Moves a page to another path, and on 3.x optionally to another locale,
     * with the links to it rewritten where `updateLinks` asks (3.x only: 2.x
     * has no such option). The id does not change.
     */
    async movePage(id: string, path: string, opts: { locale?: string; updateLinks: boolean }): Promise<{ notes: string[] }> {
        const { generation, siteId } = await this.#detect();
        const to = normalizePath(path);
        if (generation === 3) {
            const res = await this.#http.put<{ relinked?: { pages?: unknown[]; skipped?: unknown[] } }>(`/_api/sites/${siteId}/pages/${id}/path`, {
                path: to,
                ...(opts.locale === undefined ? {} : { locale: opts.locale }),
                updateLinks: opts.updateLinks
            });
            const relinked = res.relinked?.pages?.length ?? 0;
            const skipped = res.relinked?.skipped?.length ?? 0;
            return {
                notes: opts.updateLinks
                    ? [`Links to it were rewritten on ${relinked} page(s)${skipped === 0 ? '' : `; ${skipped} could not be rewritten and still point at the old path`}.`]
                    : []
            };
        }
        const current = await this.#v2Raw(Number(id));
        const data = await this.#gql<{ pages?: { move?: { responseResult?: ResponseResult } } }>(
            'mutation($id:Int!,$destinationPath:String!,$destinationLocale:String!){ pages { move(id:$id, destinationPath:$destinationPath, destinationLocale:$destinationLocale) { responseResult { succeeded errorCode slug message } } } }',
            { id: Number(id), destinationPath: to, destinationLocale: opts.locale ?? str(current.locale) }
        );
        this.#assertSucceeded(data.pages?.move?.responseResult, 'move the page');
        return { notes: [] };
    }

    // --- the whole API ---

    readonly #v3Reference = cached(3_600_000, async () => v3Entries(await this.#public.get('/_api/json')));
    readonly #v2Schema = cached(3_600_000, async () => (await this.#gql<{ __schema: GqlSchema }>(INTROSPECTION)).__schema);

    /**
     * The API's own reference, searched: on 3.x its OpenAPI document, on 2.x
     * its GraphQL schema. `METHOD /path` (3.x) or a type name (2.x) gives that
     * one entry in full; anything else is words to rank the operations by.
     */
    async apiReference(search: string, limit: number): Promise<{ generation: WikiGeneration; exact: string | undefined; lines: string[]; total: number }> {
        const generation = await this.generation();
        const one = /^(GET|POST|PUT|PATCH|DELETE)\s+(\S+)$/i.exec(search.trim());
        if (generation === 3) {
            const entries = await this.#v3Reference();
            if (one !== null) {
                const hit = findEntry(entries, one[1] as string, one[2] as string);
                if (hit === undefined) throw new ServiceError('NotFound', this.id, `this Wiki.js has no ${one[1]?.toUpperCase()} ${one[2]}`, { remedy: 'Search the reference by words to find the right path.' });
                return { generation, exact: hit.text, lines: [], total: 1 };
            }
            const ranked = searchEntries(entries.map(e => ({ ...e, name: `${e.method} ${e.path}` })), search, limit);
            return { generation, exact: undefined, lines: ranked.hits.map(e => `${e.method} ${e.path} [${e.access}]: ${e.summary}`), total: ranked.total };
        }
        const schema = await this.#v2Schema();
        const type = v2Type(schema, search.trim());
        if (type !== undefined) return { generation, exact: type, lines: [], total: 1 };
        const ranked = searchEntries(v2Entries(schema), search, limit);
        return { generation, exact: undefined, lines: ranked.hits.map(e => e.text), total: ranked.total };
    }

    /** The 3.x reference entry a write goes to, for its preview; undefined when the wiki lists none. */
    async apiEntry(method: string, path: string): Promise<ApiEntry | undefined> {
        if ((await this.generation()) !== 3) return undefined;
        try {
            return findEntry(await this.#v3Reference(), method, path);
        } catch {
            return undefined;
        }
    }

    /** The path as it will be sent: `{siteId}` filled in, under `/_api`. */
    async apiPathOf(path: string, params: Readonly<Record<string, string | number | boolean>> = {}): Promise<string> {
        const { generation, siteId } = await this.#detect();
        if (generation !== 3) throw new Error('Wiki.js 2 has no REST API: send `graphql` instead.');
        return apiPath(path, siteId as string, params);
    }

    /** A 3.x call of any method. The token first; the admin key, when there is one, if the token is refused. */
    async apiSend(method: string, path: string, body?: { json: unknown } | { bytes: Uint8Array; contentType: string }): Promise<ApiAnswer> {
        const request = `${method} ${path}`;
        try {
            return { request, via: 'token', text: await this.#http.send(method, path, body) };
        } catch (err) {
            if (this.#admin === undefined || !(err instanceof ServiceError) || err.kind !== 'AuthFailed') throw err;
            try {
                return { request, via: 'admin key', text: await this.#admin.send(method, path, body) };
            } catch (adminErr) {
                if (!(adminErr instanceof ServiceError)) throw adminErr;
                throw new ServiceError(adminErr.kind, this.id, `refused with the token (${err.detail}) and with the admin API key (${adminErr.detail})`, {
                    remedy: 'The call needs a permission neither credential has: a personal access token scope for page, asset, comment, glossary, navigation and approval routes, or an admin API key whose groups hold the permission for the rest.'
                });
            }
        }
    }

    /** One 2.x GraphQL document, answered as Wiki.js wrote it, errors included. */
    async apiGraphql(query: string, variables: Record<string, unknown> = {}): Promise<ApiAnswer> {
        if ((await this.generation()) !== 2) throw new Error('Wiki.js 3 has no GraphQL API: send `method` and `path` instead.');
        return { request: 'POST /graphql', via: 'token', text: await this.#http.send('POST', '/graphql', { json: { query, variables } }) };
    }

    /** A file into the wiki's assets: 3.x takes the bytes under a folder path, 2.x a multipart form under a folder id. */
    async uploadAsset(file: { name: string; bytes: Uint8Array; contentType: string }, folder?: string): Promise<ApiAnswer> {
        const { generation, siteId } = await this.#detect();
        if (generation === 3) {
            const path = apiPath(`/sites/${siteId}/assets`, siteId as string, {
                fileName: file.name,
                ...(folder === undefined || folder === '' ? {} : { folderPath: folder.replace(/^\/+|\/+$/g, '') })
            });
            return this.apiSend('POST', path, { bytes: file.bytes, contentType: file.contentType });
        }
        if (folder !== undefined && folder !== '' && !/^\d+$/.test(folder)) {
            throw new Error('On Wiki.js 2, `folder` is an asset folder id (a whole number; 0 is the root). Find ids with wiki_api: { assets { folders(parentFolderId: 0) { id name } } }.');
        }
        const form = new FormData();
        form.append('mediaUpload', JSON.stringify({ folderId: folder === undefined || folder === '' ? 0 : Number(folder) }));
        form.append('mediaUpload', new Blob([new Uint8Array(file.bytes)], { type: file.contentType }), file.name);
        return { request: 'POST /u', via: 'token', text: await this.#http.send('POST', '/u', { multipart: form }) };
    }

    // --- 3.x ---

    async #searchV3(siteId: string, q: WikiSearchQuery): Promise<WikiSearch> {
        const pages: WikiPageSummary[] = [];
        let total: number;
        let offset = q.offset;
        const want = q.limit;
        // 3.x caps a request at 100, so a larger window is read in steps.
        for (;;) {
            const params = new URLSearchParams();
            if (q.query !== undefined && q.query !== '') params.set('query', q.query);
            if (q.path !== undefined && q.path !== '') params.set('path', normalizePath(q.path));
            if (q.tags !== undefined && q.tags.length > 0) params.set('tags', q.tags.join(','));
            if (q.locale !== undefined) params.set('locales', q.locale);
            if (q.query === undefined || q.query === '') {
                params.set('orderBy', 'updatedAt');
                params.set('orderByDirection', 'desc');
            }
            const size = Math.min(V3_PAGE_SIZE, want - pages.length);
            params.set('offset', String(offset));
            params.set('limit', String(size));
            const res = await this.#http.get<{ results?: V3Page[]; totalHits?: number }>(`/_api/sites/${siteId}/pages/search?${params.toString()}`);
            const rows = res.results ?? [];
            total = res.totalHits ?? rows.length;
            pages.push(...rows.map(summaryV3));
            offset += rows.length;
            if (rows.length < size || pages.length >= want || offset >= total) break;
        }
        return { pages, total, notes: [] };
    }

    async #pageV3(siteId: string, ref: WikiRef): Promise<WikiPage> {
        let url: string;
        if ('id' in ref) {
            if (!UUID.test(ref.id)) {
                throw new ServiceError('NotFound', this.id, `"${ref.id}" is not a Wiki.js 3 page id`, {
                    remedy: 'A Wiki.js 3 page id is a UUID; give the page path instead, or take the id from search_wiki.'
                });
            }
            url = `/_api/sites/${siteId}/pages/${ref.id}?withContent=true`;
        } else {
            const path = normalizePath(ref.path);
            const params = new URLSearchParams({ withContent: 'true', path });
            if (ref.locale !== undefined) params.set('locale', ref.locale);
            url = `/_api/sites/${siteId}/pages/${pathHash(path)}?${params.toString()}`;
        }
        const page = await this.#http.get<V3Page>(url);
        if (page.isLocked === true) {
            throw new ServiceError('UpstreamError', this.id, 'this page is password protected and its text was withheld', {
                remedy: 'Open it in Wiki.js, or give arr-mcp a token whose user may edit the page.'
            });
        }
        return {
            id: str(page.id),
            path: str(page.path),
            locale: str(page.locale),
            title: str(page.title),
            description: str(page.description),
            tags: page.tags ?? [],
            editor: str(page.editor),
            ...(optStr(page.contentType) === undefined ? {} : { contentType: str(page.contentType) }),
            content: str(page.content),
            published: page.publishState !== 'draft',
            ...(optStr(page.createdAt) === undefined ? {} : { createdAt: str(page.createdAt) }),
            ...(optStr(page.updatedAt) === undefined ? {} : { updatedAt: str(page.updatedAt) }),
            ...(optStr(page.authorName) === undefined ? {} : { author: str(page.authorName) })
        };
    }

    /** Asks 3.x to render the page the way its editor would. A wiki without the renderer keeps arr-mcp's render. */
    async #rerender(siteId: string, id: string): Promise<string[]> {
        if (id === '') return [];
        try {
            await this.#http.post(`/_api/sites/${siteId}/pages/${id}/render`, {}, true);
            return ['Wiki.js queued the page to be rendered again by its own renderer.'];
        } catch (err) {
            logger.debug({ service: this.id, err }, 'server-side render unavailable; keeping the markdown-it render');
            return ['Rendered by arr-mcp: this Wiki.js has no server-side renderer (the Puppeteer extension), so Wiki.js-specific Markdown extensions show as plain text until the page is opened and saved in the editor.'];
        }
    }

    // --- 2.x ---

    async #searchV2(q: WikiSearchQuery): Promise<WikiSearch> {
        const notes: string[] = [];
        const prefix = q.path === undefined || q.path === '' ? undefined : normalizePath(q.path);
        let pages: WikiPageSummary[];
        if (q.query !== undefined && q.query !== '') {
            const data = await this.#gql<{ pages?: { search?: { results?: { id?: string; title?: string; description?: string; path?: string; locale?: string }[] } } }>(
                'query($query:String!,$path:String,$locale:String){ pages { search(query:$query, path:$path, locale:$locale) { results { id title description path locale } totalHits } } }',
                { query: q.query, ...(prefix === undefined ? {} : { path: prefix }), ...(q.locale === undefined ? {} : { locale: q.locale }) }
            );
            pages = (data.pages?.search?.results ?? []).map(r => ({
                id: str(r.id),
                path: str(r.path),
                locale: str(r.locale),
                title: str(r.title),
                ...(optStr(r.description) === undefined ? {} : { description: str(r.description) })
            }));
            if (q.tags !== undefined && q.tags.length > 0) notes.push('Wiki.js 2 search does not filter by tag, so `tags` was applied only when listing without `query`.');
            if (await this.#basicSearchEngine()) {
                notes.push(
                    "This Wiki.js 2 uses its basic search engine, which matches titles and descriptions only, not page text. Turn on the PostgreSQL engine under Administration → Search Engine to search the text; or list pages without `query` and read them."
                );
            }
        } else {
            const data = await this.#gql<{ pages?: { list?: (V2Page & { tags?: string[] })[] } }>(
                'query($limit:Int,$tags:[String!],$locale:String){ pages { list(limit:$limit, orderBy:UPDATED, orderByDirection:DESC, tags:$tags, locale:$locale) { id path locale title description tags updatedAt } } }',
                {
                    limit: V2_LIST_LIMIT,
                    ...(q.tags === undefined || q.tags.length === 0 ? {} : { tags: q.tags }),
                    ...(q.locale === undefined ? {} : { locale: q.locale })
                }
            );
            pages = (data.pages?.list ?? []).map(p => ({
                id: String(p.id ?? ''),
                path: str(p.path),
                locale: str(p.locale),
                title: str(p.title),
                ...(optStr(p.description) === undefined ? {} : { description: str(p.description) }),
                tags: (p.tags ?? []).map(t => (typeof t === 'string' ? t : str(t.tag))),
                ...(optStr(p.updatedAt) === undefined ? {} : { updatedAt: str(p.updatedAt) })
            }));
        }
        if (prefix !== undefined) pages = pages.filter(p => p.path === prefix || p.path.startsWith(`${prefix}/`));
        const total = pages.length;
        return { pages: pages.slice(q.offset, q.offset + q.limit), total, notes };
    }

    async #basicSearchEngine(): Promise<boolean> {
        try {
            const data = await this.#gql<{ search?: { searchEngines?: { key?: string; isEnabled?: boolean }[] } }>('{ search { searchEngines { key isEnabled } } }');
            return (data.search?.searchEngines ?? []).some(e => e.key === 'db' && e.isEnabled === true);
        } catch {
            // A key that may not read the setting; say nothing rather than guess.
            return false;
        }
    }

    async #v2Raw(id: number): Promise<V2Page> {
        if (!Number.isInteger(id) || id <= 0) {
            throw new ServiceError('NotFound', this.id, 'a Wiki.js 2 page id is a whole number', {
                remedy: 'Give the page path instead, or take the id from search_wiki.'
            });
        }
        const data = await this.#gql<{ pages?: { single?: V2Page | null } }>(`query($id:Int!){ pages { single(id:$id) { ${V2_PAGE_FIELDS} } } }`, { id });
        const page = data.pages?.single;
        if (page == null) throw new ServiceError('NotFound', this.id, `no page with id ${id}`);
        return page;
    }

    async #pageV2(ref: WikiRef): Promise<WikiPage> {
        let page: V2Page;
        if ('id' in ref) {
            page = await this.#v2Raw(Number(ref.id));
        } else {
            const locale = ref.locale ?? (await this.#v2Locale());
            const data = await this.#gql<{ pages?: { singleByPath?: V2Page | null } }>(
                `query($path:String!,$locale:String!){ pages { singleByPath(path:$path, locale:$locale) { ${V2_PAGE_FIELDS} } } }`,
                { path: normalizePath(ref.path), locale }
            );
            const found = data.pages?.singleByPath;
            if (found == null) throw new ServiceError('NotFound', this.id, `no page at ${locale}/${normalizePath(ref.path)}`);
            page = found;
        }
        return {
            id: String(page.id ?? ''),
            path: str(page.path),
            locale: str(page.locale),
            title: str(page.title),
            description: str(page.description),
            tags: tagsOf(page.tags),
            editor: str(page.editor),
            ...(optStr(page.contentType) === undefined ? {} : { contentType: str(page.contentType) }),
            content: str(page.content),
            published: page.isPublished !== false,
            ...(optStr(page.createdAt) === undefined ? {} : { createdAt: str(page.createdAt) }),
            ...(optStr(page.updatedAt) === undefined ? {} : { updatedAt: str(page.updatedAt) }),
            ...(optStr(page.authorName) === undefined ? {} : { author: str(page.authorName) })
        };
    }

    /**
     * One GraphQL call. 2.x answers errors with a 200 and an `errors` list, so
     * the codes that mean something here are turned into the kinds the rest of
     * arr-mcp reports: 6003 is a missing page, 1019 a key that is not one.
     */
    async #gql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
        const res = await this.#http.post<Gql<T>>('/graphql', { query, variables });
        const first = res.errors?.[0];
        if (first !== undefined) {
            const code = first.extensions?.exception?.code;
            const message = fenceText(str(first.message), { service: this.id, field: 'message' });
            if (code === 6003) throw new ServiceError('NotFound', this.id, message);
            if (code === 1019 || first.message === 'Forbidden') {
                throw new ServiceError('AuthFailed', this.id, message, { remedy: REMEDY });
            }
            throw new ServiceError('UpstreamError', this.id, message);
        }
        if (res.data === undefined) throw new ServiceError('UpstreamError', this.id, 'Wiki.js answered without data');
        return res.data;
    }

    #assertSucceeded(result: ResponseResult | undefined, what: string): void {
        if (result?.succeeded === true) return;
        const message = fenceText(str(result?.message) || 'no reason given', { service: this.id, field: 'message' });
        const kind = result?.slug === 'PageNotFound' ? 'NotFound' : result?.slug === 'Forbidden' ? 'AuthFailed' : 'UpstreamError';
        throw new ServiceError(kind, this.id, `Wiki.js refused to ${what}: ${message}`, kind === 'AuthFailed' ? { remedy: REMEDY } : {});
    }
}

const tagsOf = (tags: V2Page['tags']): string[] =>
    (tags ?? []).map(t => (typeof t === 'string' ? t : str(t.tag))).filter(t => t !== '');

const summaryV3 = (p: V3Page): WikiPageSummary => ({
    id: str(p.id),
    path: str(p.path),
    locale: str(p.locale),
    title: str(p.title),
    ...(optStr(p.description ?? undefined) === undefined ? {} : { description: str(p.description) }),
    tags: p.tags ?? [],
    ...(optStr(p.updatedAt) === undefined ? {} : { updatedAt: str(p.updatedAt) }),
    ...(optStr(p.highlight ?? undefined) === undefined ? {} : { excerpt: str(p.highlight) })
});
