import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { WikijsAdapter, normalizePath, pathHash, renderMarkdown } from '../src/services/wikijs.ts';
import { changedLines, newText, pageView, planSave, restoreAngles } from '../src/tools/wiki.ts';

const fixture = <T = unknown>(name: string): T => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'wikijs', `${name}.json`), 'utf8')) as T;

const config = (url: string) => ({ url, api_key: 'secret-key', timeout_ms: 5000, permissions: { safe_write: true, destructive: true } });

type Call = { method: string; path: string; auth: string | null; body: unknown };
type Answer = { status?: number; body: unknown } | ((call: Call) => { status?: number; body: unknown });

const json = (body: unknown, status = 200): Response =>
    typeof body === 'string'
        ? new Response(body, { status, headers: { 'Content-Type': 'text/html' } })
        : new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Routes by `METHOD path`, path including the query; `calls` records each request. */
function stub(routes: Record<string, Answer>, calls: Call[] = []): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const call: Call = {
            method: init?.method ?? 'GET',
            path: `${url.pathname}${url.search}`,
            auth: new Headers(init?.headers).get('Authorization'),
            body: init?.body === undefined ? undefined : JSON.parse(String(init.body))
        };
        calls.push(call);
        const key = `${call.method} ${call.path}`;
        const route = routes[key] ?? routes[`${call.method} ${url.pathname}`];
        if (route === undefined) return json({ message: `no route for ${key}` }, 404);
        const answer = typeof route === 'function' ? route(call) : route;
        return json(answer.body, answer.status ?? 200);
    }) as unknown as typeof fetch;
}

/** A 2.x: the 3.x site route answers with the app's own HTML, and GraphQL is matched by the words in the query. */
function v2(answers: [RegExp, unknown][], calls: Call[] = []): WikijsAdapter {
    return new WikijsAdapter(
        config('http://wiki.lan:3000'),
        stub(
            {
                'GET /_api/sites/wiki.lan': { body: '<!DOCTYPE html><html><title>Wiki.js</title></html>' },
                'POST /graphql': call => {
                    const query = (call.body as { query: string }).query;
                    const hit = answers.find(([re]) => re.test(query));
                    return { body: hit === undefined ? { errors: [{ message: `unexpected query ${query}` }] } : hit[1] };
                }
            },
            calls
        )
    );
}

const SITE = (fixture('v3-site') as { id: string }).id;

function v3(routes: Record<string, Answer> = {}, calls: Call[] = []): WikijsAdapter {
    return new WikijsAdapter(
        config('http://wiki.lan:3000'),
        stub(
            {
                'GET /_api/sites/wiki.lan': { body: fixture('v3-site') },
                'GET /_api/json': { body: fixture('v3-openapi-info') },
                ...routes
            },
            calls
        )
    );
}

describe('telling Wiki.js 2 from 3', () => {
    it('reads 3.x off its public site route, sent without the credential', async () => {
        const calls: Call[] = [];
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/search`]: { body: fixture('v3-search') } }, calls);
        const result = await wiki.testConnection();
        expect(result).toMatchObject({ ok: true, version: '3.9.0' });
        expect(await wiki.generation()).toBe(3);
        const site = calls.find(c => c.path === '/_api/sites/wiki.lan');
        expect(site?.auth).toBeNull();
        expect(calls.find(c => c.path === '/_api/json')?.auth).toBeNull();
        // The token goes on the route that proves it.
        expect(calls.find(c => c.path.includes('/pages/search'))?.auth).toBe('Bearer secret-key');
    });

    it('takes the app HTML on that route for 2.x, and proves the key with its own profile', async () => {
        const calls: Call[] = [];
        const wiki = v2([[/profile/, fixture('v2-profile')], [/currentVersion/, fixture('v2-version')]], calls);
        const result = await wiki.testConnection();
        expect(result).toMatchObject({ ok: true, version: '2.5.317' });
        expect(await wiki.generation()).toBe(2);
        expect(calls.filter(c => c.path === '/graphql').every(c => c.auth === 'Bearer secret-key')).toBe(true);
    });

    it('fails a 2.x key that only reads as a guest, naming where keys are made', async () => {
        const wiki = v2([[/profile/, fixture('v2-profile-guest')]]);
        const result = await wiki.testConnection();
        expect(result.ok).toBe(false);
        expect(result.error?.kind).toBe('AuthFailed');
        expect(result.error?.remedy).toMatch(/API Access/);
        expect(result.error?.remedy).toMatch(/personal access token/);
    });

    it('fails a bad 3.x token with what Wiki.js said', async () => {
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/search`]: { status: 401, body: fixture('v3-bad-token') } });
        const result = await wiki.testConnection();
        expect(result.ok).toBe(false);
        expect(result.error?.kind).toBe('AuthFailed');
        expect(result.error?.detail).toContain('Token');
    });
});

describe('reading pages', () => {
    it('hashes a path the way Wiki.js 3 does', () => {
        // Both hashes were read off a live 3.9.0.
        expect(pathHash('homelab/docker')).toBe('d838f3a1c4c22');
        expect(fixture<{ hash: string }>('v3-page').hash).toBe(pathHash('homelab/docker'));
    });

    it('reduces a pasted URL or slashes to the stored path', () => {
        expect(normalizePath('https://wiki.lan/homelab/docker/')).toBe('homelab/docker');
        expect(normalizePath('/homelab/docker')).toBe('homelab/docker');
        expect(normalizePath('/')).toBe('home');
    });

    it('opens a 3.x page by the hash of its path, with its content', async () => {
        const calls: Call[] = [];
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/d838f3a1c4c22`]: { body: fixture('v3-page') } }, calls);
        const page = await wiki.getPage({ path: '/homelab/docker' });
        expect(page).toMatchObject({ title: 'Docker setup', editor: 'markdown', published: true, tags: ['homelab', 'docker'] });
        expect(page.content).toContain('Jellyfin');
        const call = calls.find(c => c.path.startsWith(`/_api/sites/${SITE}/pages/d838`));
        expect(call?.path).toContain('withContent=true');
        expect(call?.path).toContain('path=homelab%2Fdocker');
    });

    it('reports a missing 3.x page as not found', async () => {
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/${pathHash('nope')}`]: { status: 404, body: fixture('v3-missing') } });
        await expect(wiki.getPage({ path: 'nope' })).rejects.toMatchObject({ kind: 'NotFound' });
    });

    it('reports a missing 2.x page as not found, from its GraphQL error code', async () => {
        const wiki = v2([[/localization/, fixture('v2-locale')], [/singleByPath/, fixture('v2-single-missing')]]);
        await expect(wiki.getPage({ path: 'nope' })).rejects.toMatchObject({ kind: 'NotFound' });
    });

    it('lists 2.x pages under a path, newest first, from the full list', async () => {
        const wiki = v2([[/list\(/, fixture('v2-list')]]);
        const found = await wiki.search({ path: 'homelab', limit: 10, offset: 0 });
        expect(found.pages.map(p => p.path)).toEqual(['homelab/backups', 'homelab/docker']);
        expect(found.total).toBe(2);
    });

    it("says when 2.x's basic engine cannot search page text", async () => {
        const wiki = v2([[/search\(query/, fixture('v2-search')], [/searchEngines/, fixture('v2-search-engines')]]);
        const found = await wiki.search({ query: 'docker', limit: 10, offset: 0 });
        expect(found.pages[0]).toMatchObject({ id: '2', path: 'homelab/docker' });
        expect(found.notes.join(' ')).toMatch(/titles and descriptions only/);
    });

    it('reads a 3.x search window larger than 100 in steps', async () => {
        const calls: Call[] = [];
        const many = (offset: number, n: number) => ({
            totalHits: 150,
            results: Array.from({ length: n }, (_, i) => ({ id: `00000000-0000-4000-8000-${String(offset + i).padStart(12, '0')}`, path: `p/${offset + i}`, locale: 'en', title: `P${offset + i}` }))
        });
        const wiki = v3(
            {
                [`GET /_api/sites/${SITE}/pages/search`]: call => {
                    const q = new URLSearchParams(call.path.split('?')[1]);
                    return { body: many(Number(q.get('offset')), Math.min(Number(q.get('limit')), 150 - Number(q.get('offset')))) };
                }
            },
            calls
        );
        const found = await wiki.search({ limit: 150, offset: 0 });
        expect(found.pages).toHaveLength(150);
        expect(found.total).toBe(150);
        expect(calls.filter(c => c.path.includes('/pages/search')).map(c => new URLSearchParams(c.path.split('?')[1]).get('limit'))).toEqual(['100', '50']);
    });
});

describe('writing pages', () => {
    it('sends every field on a 2.x update, so the page stays published', async () => {
        const calls: Call[] = [];
        const wiki = v2(
            [
                [/single\(id/, fixture('v2-single')],
                [/update\(id/, { data: { pages: { update: { responseResult: { succeeded: true, slug: 'ok', message: 'Page has been updated.' } } } } }]
            ],
            calls
        );
        await wiki.updatePage('2', { content: 'New text' });
        const update = calls.find(c => /update\(id/.test((c.body as { query?: string } | undefined)?.query ?? ''));
        const vars = (update?.body as { variables: Record<string, unknown> }).variables;
        // A live 2.5.317 given only `content` wrote it, unpublished the page, then failed.
        expect(vars).toMatchObject({
            id: 2,
            content: 'New text',
            title: 'Docker setup',
            description: 'How containers are run',
            editor: 'markdown',
            isPublished: true,
            isPrivate: false,
            locale: 'en',
            path: 'homelab/docker',
            tags: ['homelab', 'docker']
        });
    });

    it("reports a 2.x refusal in Wiki.js's own words", async () => {
        const wiki = v2([[/localization/, fixture('v2-locale')], [/create\(content/, fixture('v2-create-duplicate')]]);
        await expect(wiki.createPage({ path: 'home', title: 'Dup', content: 'x' })).rejects.toThrow(/already exists/);
    });

    it('renders Markdown for a 3.x page, then asks the server to render it again', async () => {
        const calls: Call[] = [];
        const wiki = v3(
            {
                [`POST /_api/sites/${SITE}/pages`]: { body: { ok: true, page: { id: '11111111-2222-4333-8444-555555555555', path: 'notes/new', locale: 'en', title: 'New' } } },
                [`POST /_api/sites/${SITE}/pages/11111111-2222-4333-8444-555555555555/render`]: { status: 202, body: { ok: true } }
            },
            calls
        );
        const result = await wiki.createPage({ path: 'notes/new', title: 'New', content: '# Hi\n\nSome **bold** text.' });
        const create = calls.find(c => c.method === 'POST' && c.path === `/_api/sites/${SITE}/pages`)?.body as Record<string, unknown>;
        expect(create['render']).toContain('<strong>bold</strong>');
        expect(create).toMatchObject({ path: 'notes/new', editor: 'markdown', publishState: 'published' });
        expect(result.notes.join(' ')).toMatch(/queued/);
    });

    it('keeps its own render on a 3.x without a server-side renderer, and says so', async () => {
        const wiki = v3({
            [`POST /_api/sites/${SITE}/pages`]: { body: { ok: true, page: { id: '11111111-2222-4333-8444-555555555555', path: 'n', locale: 'en', title: 'N' } } },
            [`POST /_api/sites/${SITE}/pages/11111111-2222-4333-8444-555555555555/render`]: { status: 503, body: { message: 'Rendering is unavailable' } }
        });
        const result = await wiki.createPage({ path: 'n', title: 'N', content: 'x' });
        expect(result.notes.join(' ')).toMatch(/no server-side renderer/);
    });

    it('sends only the changed fields on 3.x, with a render beside new content', async () => {
        const calls: Call[] = [];
        const id = fixture<{ id: string }>('v3-page').id;
        const wiki = v3(
            {
                [`GET /_api/sites/${SITE}/pages/${id}`]: { body: fixture('v3-page') },
                [`PATCH /_api/sites/${SITE}/pages/${id}`]: { body: { ok: true, page: fixture('v3-page') } },
                [`POST /_api/sites/${SITE}/pages/${id}/render`]: { status: 202, body: { ok: true } }
            },
            calls
        );
        await wiki.updatePage(id, { content: 'Changed **text**' });
        const patch = calls.find(c => c.method === 'PATCH')?.body as Record<string, unknown>;
        expect(Object.keys(patch).sort()).toEqual(['content', 'render']);
        expect(patch['render']).toContain('<strong>text</strong>');
    });

    it('refuses new text for a 3.x page whose editor arr-mcp cannot render', async () => {
        const page: Record<string, unknown> = { ...fixture<Record<string, unknown>>('v3-page'), editor: 'asciidoc' };
        const id = page['id'] as string;
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/${id}`]: { body: page } });
        await expect(wiki.updatePage(id, { content: 'x' })).rejects.toThrow(/asciidoc/);
    });

    it("passes on 3.x's own reason for a refused write", async () => {
        const wiki = v3({ [`POST /_api/sites/${SITE}/pages`]: { status: 409, body: fixture('v3-duplicate') } });
        await expect(wiki.createPage({ path: 'homelab/docker', title: 'Dup', content: 'x' })).rejects.toThrow(/already exists at this path/);
    });
});

describe('the wiki tools', () => {
    it('turns fenced brackets back into brackets, unless the page holds the escapes', () => {
        expect(restoreAngles('a \\u003cbr\\u003e b', 'plain')).toBe('a <br> b');
        expect(restoreAngles('a \\u003cbr\\u003e b', 'docs about \\u003c escapes')).toBe('a \\u003cbr\\u003e b');
    });

    it('applies edits only where each matches exactly once', () => {
        const text = 'one\ntwo\nthree\ntwo';
        expect(newText(text, { edits: [{ find: 'one', replace: '1' }] })).toBe('1\ntwo\nthree\ntwo');
        expect(() => newText(text, { edits: [{ find: 'two', replace: '2' }] })).toThrow(/occurs 2 times/);
        expect(() => newText(text, { edits: [{ find: 'four', replace: '4' }] })).toThrow(/does not occur/);
        expect(newText(text, { append: 'end' })).toBe('one\ntwo\nthree\ntwo\n\nend');
        expect(() => newText(text, { content: 'x', append: 'y' })).toThrow(/cannot be combined/);
        expect(newText(text, {})).toBeUndefined();
    });

    it('names the lines a change takes out and puts in', () => {
        expect(changedLines('a\nb\nc', 'a\nB\nc')).toEqual({ from: 2, removed: ['b'], added: ['B'] });
        expect(changedLines('a', 'a\nb')).toEqual({ from: 2, removed: [], added: ['b'] });
    });

    it('returns a long page in windows, fenced whole', () => {
        const page = { id: '2', path: 'p', locale: 'en', title: 'T', description: '', tags: [], editor: 'markdown', content: 'x'.repeat(5000) + '<b>', published: true };
        const first = pageView(page, 3000, 0);
        expect(first).toMatchObject({ contentLength: 5003, contentReturned: 3000, contentTruncated: true });
        const last = pageView(page, 3000, 3000);
        expect(last.contentReturned).toBe(2003);
        expect(last.content).toContain('\\u003cb\\u003e');
        expect(last.content).not.toContain('[truncated]');
    });

    it('previews a new page at a path where none exists', async () => {
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/${pathHash('notes/new')}`]: { status: 404, body: fixture('v3-missing') } });
        const plan = await planSave(wiki, { update_links: true, path: 'notes/new', title: 'New', content: '# New' });
        expect(plan.args).toMatchObject({ mode: 'create', path: 'notes/new', title: 'New' });
        expect(plan.effects.join(' ')).toMatch(/renders it/);
        await expect(planSave(wiki, { update_links: true, path: 'notes/new', content: 'x' })).rejects.toThrow(/send `title` and `content`/);
    });

    it('previews an edit as the fields and lines it changes, and a no-op as one', async () => {
        const page = fixture<{ id: string; content: string }>('v3-page');
        const wiki = v3({ [`GET /_api/sites/${SITE}/pages/${page.id}`]: { body: page } });
        const plan = await planSave(wiki, { update_links: true, id: page.id, edits: [{ find: 'Jellyfin', replace: 'Jellyfin and Plex' }], tags: ['homelab'] });
        expect(plan.args).toMatchObject({ mode: 'update', id: page.id, patch: { tags: ['homelab'] } });
        expect((plan.args as { patch: { content: string } }).patch.content).toContain('Jellyfin and Plex');
        expect(plan.effects.join('\n')).toMatch(/Tags: homelab, docker → homelab/);
        const same = await planSave(wiki, { update_links: true, id: page.id, title: 'Docker setup' });
        expect(same.noop).toBe(true);
    });

    it('renders Markdown with markdown-it', () => {
        expect(renderMarkdown('# T\n\n- a\n- b')).toBe('<h1>T</h1>\n<ul>\n<li>a</li>\n<li>b</li>\n</ul>\n');
    });
});
