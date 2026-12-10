import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { VikunjaAdapter, filterOf, htmlToText, mergeTask, textToHtml, toTask, type RawTask } from '../src/services/vikunja.ts';
import { applyManage, defaultProject, endOfDay, parseDue, planManage, readTasks, sortTasks } from '../src/tools/tasks.ts';

const fixture = <T = unknown>(name: string): T => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'vikunja', `${name}.json`), 'utf8')) as T;

const config = { url: 'http://vikunja.lan:3456', api_key: 'tk_secret', timeout_ms: 5000, permissions: { safe_write: true, destructive: true } };

type Call = { method: string; path: string; auth: string | null; body: unknown };
type Answer = { status?: number; body: unknown } | ((call: Call) => { status?: number; body: unknown });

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
        const route = routes[`${call.method} ${call.path}`] ?? routes[`${call.method} ${url.pathname}`];
        if (route === undefined) return new Response(JSON.stringify({ code: 0, message: `no route for ${call.method} ${call.path}` }), { status: 404 });
        const answer = typeof route === 'function' ? route(call) : route;
        return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;
}

const base: Record<string, Answer> = {
    'GET /api/v1/info': { body: fixture('info') },
    'GET /api/v1/projects': { body: fixture('projects') },
    'GET /api/v1/labels': { body: fixture('labels') },
    'GET /api/v1/tasks': { body: fixture('tasks') },
    'GET /api/v1/tasks/3': { body: fixture('task') },
    'GET /api/v1/tasks/3/comments': { body: fixture('comments') }
};

const adapter = (routes: Record<string, Answer> = {}, calls: Call[] = []) => new VikunjaAdapter(config, stub({ ...base, ...routes }, calls));

describe('VikunjaAdapter', () => {
    it('proves the token on a route that needs one, and reads the version from /info', async () => {
        const calls: Call[] = [];
        const result = await adapter({}, calls).testConnection();
        expect(result).toMatchObject({ ok: true, service: 'vikunja', version: '2.6.0' });
        expect(calls[0]).toMatchObject({ path: '/api/v1/projects?per_page=1', auth: 'Bearer tk_secret' });
    });

    it('names the token permissions when Vikunja refuses it', async () => {
        const result = await adapter({ 'GET /api/v1/projects': { status: 401, body: fixture('error-token') } }).testConnection();
        expect(result.ok).toBe(false);
        expect(result.error?.kind).toBe('AuthFailed');
        expect(result.error?.detail).toContain('invalid token');
        expect(result.error?.remedy).toMatch(/Task Labels: create, delete/);
    });

    it('leaves out the saved filters Vikunja lists as projects', async () => {
        const projects = await adapter().listProjects();
        expect(projects.map(p => p.title)).toEqual(['Inbox', 'Home', 'Homelab']);
        expect(fixture<{ id: number }[]>('projects').some(p => p.id < 0)).toBe(true);
    });

    it('reads page after page until one comes back short', async () => {
        const calls: Call[] = [];
        const page = (n: number, size: number) => Array.from({ length: size }, (_, i) => ({ ...fixture<RawTask[]>('tasks')[0], id: n * 100 + i }));
        const vikunja = adapter(
            {
                'GET /api/v1/tasks': call => {
                    const p = Number(new URLSearchParams(call.path.split('?')[1]).get('page'));
                    return { body: p === 1 ? page(1, 50) : page(2, 7) };
                }
            },
            calls
        );
        const { tasks, capped } = await vikunja.listTasks({ done: false });
        expect(tasks).toHaveLength(57);
        expect(capped).toBe(false);
        expect(calls.map(c => new URLSearchParams(c.path.split('?')[1]).get('filter'))).toEqual(['done = false', 'done = false']);
    });

    it('sends the whole task back on update, since Vikunja replaces it', async () => {
        const calls: Call[] = [];
        const raw = fixture<RawTask>('task');
        const vikunja = adapter({ 'POST /api/v1/tasks/3': call => ({ body: call.body }) }, calls);
        await vikunja.updateTask(raw, { done: true });
        const sent = calls.find(c => c.method === 'POST')?.body as RawTask;
        // A live 2.6.0 given only `done` cleared the due date and the priority.
        expect(sent).toMatchObject({ done: true, due_date: raw.due_date, priority: raw.priority, title: raw.title, project_id: raw.project_id });
    });

    it('clears a due date with the zero time Vikunja uses for none', () => {
        expect(mergeTask(fixture<RawTask>('task'), { dueDate: null }).due_date).toBe('0001-01-01T00:00:00Z');
    });

    it('builds the filter Vikunja takes', () => {
        expect(filterOf({ done: false, projectIds: [2, 3], dueBefore: new Date('2026-12-11T20:00:00.000Z'), labelIds: [1], priorityMin: 3 })).toBe(
            'done = false && project in 2, 3 && due_date < 2026-12-11T20:00:00Z && labels in 1 && priority >= 3'
        );
        expect(filterOf({})).toBe('');
    });
});

describe('descriptions', () => {
    it("reads Vikunja's checklist HTML as plain text", () => {
        expect(toTask(fixture<RawTask>('task-checklist')).description).toBe('[x] Pick restic\n[ ] Schedule nightly & weekly');
    });

    it('reads paragraphs and lists', () => {
        expect(htmlToText('<p>Read the <b>migration</b> guide first.</p><ul><li>backup db</li><li>new container</li></ul>')).toBe(
            'Read the migration guide first.\n\n- backup db\n- new container'
        );
    });

    it('writes plain text as the HTML Vikunja edits, escaping what looks like markup', () => {
        expect(textToHtml('Hello <b>\n\n- one\n- two')).toBe('<p>Hello &lt;b&gt;</p><ul><li><p>one</p></li><li><p>two</p></li></ul>');
        const checklist = textToHtml('[x] done\n[ ] todo');
        expect(checklist).toContain('data-type="taskList"');
        expect(htmlToText(checklist)).toBe('[x] done\n[ ] todo');
    });
});

describe('the task tools', () => {
    const now = new Date('2026-12-10T16:00:00Z');

    it('reads a date without a time as noon that day, local', () => {
        const due = parseDue('2026-12-24', now) as string;
        expect(new Date(due).getHours()).toBe(12);
        expect(new Date(due).getDate()).toBe(24);
        expect(parseDue('', now)).toBeNull();
        expect(() => parseDue('next tuesday', now)).toThrow(/not a date/);
    });

    it('puts a new task in Inbox when no project is named', () => {
        expect(defaultProject([{ id: 2, title: 'Home', archived: false }, { id: 1, title: 'Inbox', archived: false }]).id).toBe(1);
        expect(defaultProject([{ id: 2, title: 'Home', archived: false }]).id).toBe(2);
        expect(() => defaultProject([{ id: 2, title: 'Home', archived: false }, { id: 3, title: 'Work', archived: false }])).toThrow(/name the project/);
    });

    it('sorts by due date with undated tasks last', () => {
        const tasks = fixture<RawTask[]>('tasks').map(toTask);
        const sorted = sortTasks(tasks, 'due');
        const dated = sorted.filter(t => t.dueDate !== undefined);
        expect(sorted.slice(0, dated.length)).toEqual(dated);
        expect(dated.map(t => t.dueDate)).toEqual([...dated.map(t => t.dueDate)].sort());
    });

    it('asks Vikunja for open tasks due before tonight, and marks the overdue ones', async () => {
        const calls: Call[] = [];
        const result = await readTasks(adapter({}, calls), { status: 'open', due: 'today', sort: 'due', detail: 'standard', limit: 50, offset: 0 }, now);
        const filter = new URLSearchParams(calls.find(c => c.path.startsWith('/api/v1/tasks'))?.path.split('?')[1]).get('filter');
        expect(filter).toBe(`done = false && due_date < ${endOfDay(now, 0).toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
        const overdue = (result.items as { title: string; overdue?: boolean }[]).filter(t => t.overdue === true);
        expect(overdue.map(t => t.title).join(' ')).toContain('Renew TLS cert');
        expect(result.projects?.map(p => p.id)).toEqual([1, 2, 3]);
        expect(result.now).toBe(now.toISOString());
    });

    it('refuses a project name that matches nothing, listing the projects', async () => {
        await expect(readTasks(adapter(), { project: 'Garden', status: 'open', sort: 'due', detail: 'minimal', limit: 50, offset: 0 }, now)).rejects.toThrow(/Homelab/);
    });

    it('previews a new task with the labels it will create', async () => {
        const plan = await planManage(adapter(), { action: 'create', title: 'Fix fence', project: 'home', labels: ['urgent', 'garden'], due_date: '2026-12-20' }, now);
        expect(plan.args).toMatchObject({ action: 'create', projectId: 2, labelIds: [1], newLabels: ['garden'] });
        expect(plan.effects.join(' ')).toMatch(/Creates the label\(s\)/);
    });

    it('previews completing a repeating task as moving it on, and a done task as a no-op', async () => {
        const repeating = { ...fixture<RawTask>('task'), repeat_after: 86_400 };
        const plan = await planManage(adapter({ 'GET /api/v1/tasks/3': { body: repeating } }), { action: 'complete', id: 3 }, now);
        expect(plan.effects.join(' ')).toMatch(/repeats/);
        const done = { ...fixture<RawTask>('task'), done: true };
        const noop = await planManage(adapter({ 'GET /api/v1/tasks/3': { body: done } }), { action: 'complete', id: 3 }, now);
        expect(noop.noop).toBe(true);
    });

    it('refuses fields an action does not take', async () => {
        await expect(planManage(adapter(), { action: 'complete', id: 3, title: 'x' }, now)).rejects.toThrow(/does not take `title`/);
    });

    it('refuses to apply an update to a task changed since the preview', async () => {
        const changed = { ...fixture<RawTask>('task'), updated: '2030-01-01T00:00:00Z' };
        const vikunja = adapter({ 'GET /api/v1/tasks/3': { body: changed } });
        await expect(applyManage(vikunja, { action: 'update', id: 3, fields: { priority: 5 }, baseUpdated: fixture<RawTask>('task').updated as string })).rejects.toThrow(
            /changed in Vikunja after the preview/
        );
    });

    it('creates missing labels, then sets the task to exactly the wanted ones', async () => {
        const calls: Call[] = [];
        const vikunja = adapter(
            {
                'PUT /api/v1/projects/2/tasks': { body: { ...fixture<RawTask>('task'), id: 9, project_id: 2 } },
                'PUT /api/v1/labels': { body: { id: 7, title: 'garden' } },
                'PUT /api/v1/tasks/9/labels': { status: 201, body: {} }
            },
            calls
        );
        await applyManage(vikunja, { action: 'create', projectId: 2, fields: { title: 'Fix fence' }, labelIds: [1], newLabels: ['garden'] });
        expect(calls.filter(c => c.path === '/api/v1/tasks/9/labels').map(c => c.body)).toEqual([{ label_id: 1 }, { label_id: 7 }]);
    });

    it('adds and removes labels one at a time, against what the task carries now', async () => {
        const calls: Call[] = [];
        const raw: RawTask = { ...fixture<RawTask>('task'), labels: [{ id: 1, title: 'urgent' }] };
        const vikunja = adapter(
            {
                'GET /api/v1/tasks/3': { body: raw },
                'POST /api/v1/tasks/3': call => ({ body: call.body }),
                'PUT /api/v1/tasks/3/labels': { status: 201, body: {} },
                'DELETE /api/v1/tasks/3/labels/1': { body: { message: 'Successfully deleted.' } }
            },
            calls
        );
        // The task carries label 1 (urgent); the update wants only label 2.
        await applyManage(vikunja, { action: 'update', id: 3, fields: {}, labelIds: [2], newLabels: [], baseUpdated: raw.updated as string });
        expect(calls.filter(c => c.path.startsWith('/api/v1/tasks/3/labels')).map(c => `${c.method} ${c.path}`)).toEqual([
            'PUT /api/v1/tasks/3/labels',
            'DELETE /api/v1/tasks/3/labels/1'
        ]);
    });
});
