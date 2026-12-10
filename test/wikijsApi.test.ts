import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { listInstances } from '../src/config/instances.ts';
import { ConfigEditError, addInstance, updateInstance } from '../src/config/mutate.ts';
import { ConfigSchema, type Config } from '../src/config/schema.ts';
import { appResource } from '../src/api/resources.ts';
import { WikijsAdapter, pathHash } from '../src/services/wikijs.ts';
import { apiPath, findEntry, graphqlOperations, searchEntries, v2Entries, v2Type, v3Entries, type GqlSchema } from '../src/services/wikijsApi.ts';
import { planSave } from '../src/tools/wiki.ts';
import { applyApiWrite, graphqlFailure, planApiWrite, readable } from '../src/tools/wikiApi.ts';

const fixture = <T = unknown>(name: string): T => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'wikijs', `${name}.json`), 'utf8')) as T;

const SITE = fixture<{ id: string }>('v3-site').id;
const PAGE = fixture<{ id: string }>('v3-page').id;

type Call = { method: string; path: string; auth: string | null; body: unknown; contentType: string | null };
type Answer = { status?: number; body: unknown };

function stub(routes: Record<string, Answer | ((c: Call) => Answer)>, calls: Call[] = []): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        const headers = new Headers(init?.headers);
        const raw = init?.body;
        const call: Call = {
            method: init?.method ?? 'GET',
            path: `${url.pathname}${url.search}`,
            auth: headers.get('Authorization'),
            body: typeof raw === 'string' ? JSON.parse(raw) : raw,
            contentType: headers.get('content-type')
        };
        calls.push(call);
        const route = routes[`${call.method} ${call.path}`] ?? routes[`${call.method} ${url.pathname}`];
        const answer = route === undefined ? { status: 404, body: { message: `no route ${call.method} ${call.path}` } } : typeof route === 'function' ? route(call) : route;
        return new Response(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body), { status: answer.status ?? 200 });
    }) as unknown as typeof fetch;
}

const config = (extra: Record<string, unknown> = {}) => ({
    url: 'http://wiki.lan:3000',
    api_key: 'pat-token',
    timeout_ms: 5000,
    permissions: { safe_write: true, destructive: true },
    ...extra
});

const v3 = (routes: Record<string, Answer | ((c: Call) => Answer)> = {}, calls: Call[] = [], extra: Record<string, unknown> = {}) =>
    new WikijsAdapter(
        config(extra),
        stub({ 'GET /_api/sites/wiki.lan': { body: fixture('v3-site') }, 'GET /_api/json': { body: fixture('v3-openapi-subset') }, ...routes }, calls)
    );

const v2 = (routes: Record<string, Answer | ((c: Call) => Answer)> = {}, calls: Call[] = []) =>
    new WikijsAdapter(config(), stub({ 'GET /_api/sites/wiki.lan': { body: '<!DOCTYPE html><title>Wiki.js</title>' }, ...routes }, calls));

describe('API paths', () => {
    it('puts a path under /_api, fills in the site and merges the query', () => {
        expect(apiPath('/sites/{siteId}/pages/search?query=a', SITE, { limit: 5 })).toBe(`/_api/sites/${SITE}/pages/search?query=a&limit=5`);
        expect(apiPath('_api/users', SITE)).toBe('/_api/users');
        expect(apiPath('/sites/{siteId}/pages/a b', SITE)).toBe(`/_api/sites/${SITE}/pages/a%20b`);
    });

    it('refuses what would leave the wiki API, or a placeholder left empty', () => {
        expect(() => apiPath('https://evil.example/x', SITE)).toThrow(/not a full URL/);
        expect(() => apiPath('/sites/../../etc', SITE)).toThrow(/segments/);
        expect(() => apiPath('/sites/{siteId}/pages/{pageId}', SITE)).toThrow(/\{pageId\}/);
    });
});

describe('GraphQL operations', () => {
    it('tells a query from a mutation, whatever the strings and comments say', () => {
        expect([...graphqlOperations('{ pages { list { id } } }')]).toEqual(['query']);
        expect([...graphqlOperations('query Q { pages { search(query: "mutation") { totalHits } } }')]).toEqual(['query']);
        expect([...graphqlOperations('# mutation\nmutation($id: Int!) { pages { delete(id: $id) { responseResult { succeeded } } } }')]).toEqual(['mutation']);
        expect([...graphqlOperations('fragment F on Page { id } query { pages { single(id: 1) { ...F } } }')]).toEqual(['query']);
    });
});

describe('the API reference', () => {
    const entries = v3Entries(fixture('v3-openapi-subset'));

    it('says what each 3.x endpoint needs', () => {
        expect(entries.find(e => e.method === 'PUT' && e.path.endsWith('/path'))?.access).toBe('token scope pages:write');
        expect(entries.find(e => e.method === 'GET' && e.path === '/_api/users')?.access).toMatch(/^admin API key/);
    });

    it('finds an endpoint from a filled-in path', () => {
        expect(findEntry(entries, 'put', `/_api/sites/${SITE}/pages/${PAGE}/path`)?.path).toBe('/_api/sites/{siteId}/pages/{pageId}/path');
        expect(findEntry(entries, 'GET', `/sites/${SITE}/pages/search?query=x`)?.path).toBe('/_api/sites/{siteId}/pages/search');
    });

    it('ranks the endpoint whose path carries the words first', () => {
        const ranked = searchEntries(entries.map(e => ({ ...e, name: `${e.method} ${e.path}` })), 'move page path', 3);
        expect(ranked.hits[0]?.path).toBe('/_api/sites/{siteId}/pages/{pageId}/path');
    });

    it("lists 2.x's namespaced operations and types", () => {
        const schema = fixture<{ data: { __schema: GqlSchema } }>('v2-schema-subset').data.__schema;
        const ops = v2Entries(schema).map(e => e.text);
        expect(ops.some(t => t.startsWith('mutation pages.move(id: Int!, destinationPath: String!, destinationLocale: String!)'))).toBe(true);
        expect(ops.some(t => t.startsWith('query pages.list('))).toBe(true);
        expect(v2Type(schema, 'PageListItem')).toContain('path: String!');
    });
});

describe('calling the whole API', () => {
    it('answers an admin route through the admin API key when the token is refused', async () => {
        const calls: Call[] = [];
        const wiki = v3(
            {
                'GET /_api/users': c =>
                    c.auth === 'Bearer admin-key'
                        ? { body: { users: [{ id: 'u1' }] } }
                        : { status: 403, body: { message: 'This endpoint cannot be used with a personal access token.' } }
            },
            calls,
            { admin_api_key: 'admin-key' }
        );
        const answer = await wiki.apiSend('GET', await wiki.apiPathOf('/users'));
        expect(answer.via).toBe('admin key');
        expect(calls.filter(c => c.path === '/_api/users').map(c => c.auth)).toEqual(['Bearer pat-token', 'Bearer admin-key']);
    });

    it('says what both credentials were told when neither may make the call', async () => {
        const wiki = v3({ 'GET /_api/users': { status: 403, body: { message: 'nope' } } }, [], { admin_api_key: 'admin-key' });
        await expect(wiki.apiSend('GET', '/_api/users')).rejects.toThrow(/with the token .* and with the admin API key/);
    });

    it('previews a 3.x write with what Wiki.js documents it to do, and warns of page text without a render', async () => {
        const wiki = v3();
        const plan = await planApiWrite(wiki, { method: 'PATCH', path: `/sites/{siteId}/pages/${PAGE}`, body: { content: 'x' } });
        expect(plan.args).toMatchObject({ kind: 'rest', method: 'PATCH', path: `/_api/sites/${SITE}/pages/${PAGE}` });
        expect(plan.effects[0]).toMatch(/without `render`/);
        expect(plan.effects.join(' ')).toMatch(/Needs: token scope pages:write/);
    });

    it('sends a file to 3.x as its own bytes, and to 2.x as a form', async () => {
        const calls: Call[] = [];
        const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64').toString('base64');
        const three = v3({ [`POST /_api/sites/${SITE}/assets`]: { body: { ok: true } } }, calls);
        const plan = await planApiWrite(three, { upload: { file_name: 'dot.png', base64: png, folder: 'images' } });
        await applyApiWrite(three, plan.args as Parameters<typeof applyApiWrite>[1]);
        const sent = calls.find(c => c.method === 'POST');
        expect(sent?.path).toBe(`/_api/sites/${SITE}/assets?fileName=dot.png&folderPath=images`);
        expect(sent?.contentType).toBe('image/png');

        const two: Call[] = [];
        const old = v2({ 'POST /u': { body: 'ok' } }, two);
        await applyApiWrite(old, { kind: 'upload', fileName: 'dot.png', base64: png });
        expect(two.find(c => c.path === '/u')?.body).toBeInstanceOf(FormData);
    });

    it('takes only mutations as 2.x writes, and reports a refusal inside a 200', async () => {
        const wiki = v2();
        await expect(planApiWrite(wiki, { graphql: '{ pages { list { id } } }' })).rejects.toThrow(/must be a mutation/);
        expect(graphqlFailure(JSON.stringify({ data: { pages: { delete: { responseResult: { succeeded: false, message: 'Forbidden' } } } } }))).toBe('Forbidden');
        expect(graphqlFailure(JSON.stringify({ errors: [{ message: 'Bad' }] }))).toBe('Bad');
        expect(graphqlFailure(JSON.stringify({ data: { ok: true } }))).toBeUndefined();
    });

    it('refuses a call that mixes kinds', async () => {
        await expect(planApiWrite(v3(), { method: 'POST', path: '/x', graphql: 'mutation { a }' })).rejects.toThrow(/Send one of/);
    });

    it('shows JSON as JSON and binary as a length', () => {
        expect(readable('{"a":1}')).toBe('{\n "a": 1\n}');
        expect(readable('\u0000\u0001'.repeat(50))).toMatch(/binary/);
    });
});

describe('moving a page', () => {
    it('previews a move, and moves after any edit', async () => {
        const page = fixture('v3-page');
        const wiki = v3({
            [`GET /_api/sites/${SITE}/pages/${PAGE}`]: { body: page },
            [`GET /_api/sites/${SITE}/pages/${pathHash('servers/docker')}`]: { status: 404, body: { message: 'This page does not exist.' } }
        });
        const plan = await planSave(wiki, { id: PAGE, new_path: '/servers/docker', update_links: true });
        expect(plan.args).toMatchObject({ mode: 'update', patch: {}, move: { path: 'servers/docker', updateLinks: true } });
        expect(plan.effects.join(' ')).toMatch(/Links to it on other pages are rewritten/);
    });

    it('refuses a move onto a page that is there', async () => {
        const page = fixture<{ id: string }>('v3-page');
        const wiki = v3({
            [`GET /_api/sites/${SITE}/pages/${PAGE}`]: { body: page },
            [`GET /_api/sites/${SITE}/pages/${pathHash('home')}`]: { body: { ...page, id: '11111111-2222-4333-8444-555555555555', path: 'home', title: 'Home' } }
        });
        await expect(planSave(wiki, { id: PAGE, new_path: 'home', update_links: true })).rejects.toThrow(/already exists at en\/home/);
    });
});

describe('the admin API key in the config', () => {
    const AUTH = { bearer_token: 'a'.repeat(64), username: 'admin', allowed_hosts: [], allow_token_in_url: false };
    const base = (wikijs: Record<string, unknown>): Config => ConfigSchema.parse({ auth: AUTH, services: { wikijs: { url: 'http://wiki.lan:3000', api_key: 't', ...wikijs } } });
    const stored = (c: Config) => (c.services.wikijs as { admin_api_key?: string }).admin_api_key;

    it('keeps it on a blank entry, removes it when asked, and drops it when the host moves', () => {
        const config = base({ admin_api_key: 'old' });
        expect(stored(updateInstance(config, 'wikijs', { admin_api_key: '' }))).toBe('old');
        expect(stored(updateInstance(config, 'wikijs', { admin_api_key: 'new' }))).toBe('new');
        expect(stored(updateInstance(config, 'wikijs', { clear_admin_api_key: true }))).toBeUndefined();
        expect(stored(updateInstance(config, 'wikijs', { url: 'http://elsewhere.lan:3000', api_key: 't2' }))).toBeUndefined();
    });

    it('adds a new Wiki.js, with or without an admin key', () => {
        const empty = ConfigSchema.parse({ auth: AUTH, services: {} });
        expect(stored(addInstance(empty, { type: 'wikijs', fields: { url: 'http://10.20.0.101:3040', api_key: 'k' } }))).toBeUndefined();
        expect(stored(addInstance(empty, { type: 'wikijs', fields: { url: 'http://10.20.0.101:3040', api_key: 'k', admin_api_key: 'a' } }))).toBe('a');
    });

    it('refuses an environment reference typed into the form', () => {
        expect(() => updateInstance(base({}), 'wikijs', { admin_api_key: '${SECRET}' })).toThrow(ConfigEditError);
    });

    it('says whether one is set, never what it is', () => {
        const [instance] = listInstances(base({ admin_api_key: 'old' }));
        const shown = appResource(instance as Parameters<typeof appResource>[0]);
        expect(shown.adminApiKeySet).toBe(true);
        expect(JSON.stringify(shown)).not.toContain('old');
    });

    it('takes it from a file or the key, not both', () => {
        expect(() => base({ admin_api_key: 'a', admin_api_key_file: '/run/secrets/k' })).toThrow(/admin_api_key_file/);
    });
});
