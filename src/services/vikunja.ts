import type { ConfigByService, ServiceId } from '../config/schema.ts';
import { apiKeyHeader } from '../core/auth.ts';
import { SHORT_READ_TTL_MS, cached } from '../core/cache.ts';
import { ServiceError } from '../core/errors.ts';
import { ServiceHttp } from '../core/http.ts';
import { diagnoseConnection, type ConnectionDiagnosis, type ServiceAdapter } from './types.ts';

/**
 * Vikunja, through its v1 API, which every 2.x release answers. 2.4.0 added a
 * v2 API beside it and froze v1; 3.0 is to deprecate v1 and 4.0 to remove it.
 * v1 is kept here because it is the one a 2.0 to 2.3 install has.
 *
 * Found live on 2.6.0, and the reason for the shape of the writes:
 *
 * - `POST /tasks/{id}` replaces the task. A body holding only `done` cleared
 *   the due date and the priority. Every update here reads the task and sends
 *   all of it back with the change applied, which round-trips cleanly.
 * - A token that lacks a route's permission gets the same 401 as a token that
 *   does not exist, so a refusal names both possibilities and the permissions
 *   every tool here needs.
 * - Descriptions and comments are HTML from Vikunja's rich-text editor. They
 *   are read out as plain text and written in as simple HTML, so neither side
 *   has to deal in markup.
 */

export type VikunjaProject = {
    id: number;
    title: string;
    description?: string;
    parentId?: number;
    archived: boolean;
};

export type VikunjaLabel = { id: number; title: string };

export type VikunjaTask = {
    id: number;
    projectId: number;
    /** `#12`, or `HOME-12` for a project with an identifier: what the Vikunja interface shows. */
    identifier?: string;
    title: string;
    /** Plain text, converted from Vikunja's HTML. */
    description: string;
    done: boolean;
    doneAt?: string;
    dueDate?: string;
    startDate?: string;
    endDate?: string;
    /** 0 unset, 1 low … 5 do now. */
    priority: number;
    percentDone?: number;
    labels: string[];
    assignees: string[];
    /** Seconds between repeats; absent when the task does not repeat. */
    repeatAfter?: number;
    favorite: boolean;
    createdAt?: string;
    updatedAt?: string;
};

type VikunjaComment = { id: number; author: string; text: string; createdAt?: string };

export type TaskQuery = {
    search?: string;
    projectIds?: number[];
    /** Absent for both. */
    done?: boolean;
    dueBefore?: Date;
    /** Only tasks without a due date; Vikunja cannot filter on that itself. */
    noDueDate?: boolean;
    labelIds?: number[];
    priorityMin?: number;
};

/** What a create or an update may set. `null` clears a date. */
export type TaskFields = {
    title?: string;
    description?: string;
    dueDate?: string | null;
    priority?: number;
    projectId?: number;
    done?: boolean;
};

/** A task as Vikunja sends it, kept whole so an update can send it all back. */
export type RawTask = Record<string, unknown> & {
    id?: number;
    project_id?: number;
    title?: string;
    description?: string;
    done?: boolean;
    done_at?: string;
    due_date?: string;
    start_date?: string;
    end_date?: string;
    priority?: number;
    percent_done?: number;
    identifier?: string;
    labels?: { id?: number; title?: string }[] | null;
    assignees?: { username?: string; name?: string }[] | null;
    repeat_after?: number;
    is_favorite?: boolean;
    created?: string;
    updated?: string;
};

type RawProject = { id?: number; title?: string; description?: string; parent_project_id?: number; is_archived?: boolean };
type RawComment = { id?: number; comment?: string; author?: { username?: string; name?: string }; created?: string };

/** The routes the tools here use, by the names Vikunja's token form gives them. */
const TOKEN_PERMISSIONS =
    'Projects: read all, read one, create. Tasks: read all, read one, create, update, delete. Labels: read all, create. ' +
    'Task Labels: create, delete. Task Comments: read all, create.';

const REMEDY =
    'Vikunja refused the API token. It answers a token that lacks the permission for a route the same way as a token that is ' +
    `wrong or expired. Create one under Settings → API Tokens with these permissions: ${TOKEN_PERMISSIONS}`;

/** Vikunja's own ceiling per page (`max_items_per_page`, 50 by default). */
const PAGE_SIZE = 50;
/** How many pages one list reads before it stops and says so. */
const MAX_PAGES = 40;

/** Vikunja writes an unset date as the zero time. */
const realDate = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' && !v.startsWith('0001-01-01') ? v : undefined);

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

/** Vikunja's editor HTML as plain text: paragraphs and list items on their own lines, task-list items as [ ] and [x]. */
export function htmlToText(html: string): string {
    if (html === '') return '';
    return html
        // A list item wraps its text in a paragraph, which would put a blank line between items.
        .replace(/<\/p>\s*(<\/div>\s*)?<\/li>/gi, '</li>')
        .replace(/<li[^>]*data-checked="true"[^>]*>/gi, '\n[x] ')
        .replace(/<li[^>]*data-checked="false"[^>]*>/gi, '\n[ ] ')
        .replace(/<li[^>]*>/gi, '\n- ')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|h[1-6]|blockquote|pre|ul|ol|tr)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
            if (name.startsWith('#x')) return String.fromCodePoint(Number.parseInt(name.slice(2), 16));
            if (name.startsWith('#') && name !== '#39') return String.fromCodePoint(Number(name.slice(1)));
            return ENTITIES[name.toLowerCase()] ?? whole;
        })
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

const escapeHtml = (s: string): string => s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/**
 * Plain text as the HTML Vikunja's editor writes: a paragraph per blank-line
 * block, `- ` lines as a list, `[ ]`/`[x]` lines as a checklist. Everything is
 * escaped, so text that looks like markup stays text.
 */
export function textToHtml(text: string): string {
    const blocks = text.replaceAll('\r\n', '\n').trim().split(/\n{2,}/);
    return blocks
        .filter(b => b.trim() !== '')
        .map(block => {
            const lines = block.split('\n');
            if (lines.every(l => /^\s*\[( |x|X)\]\s/.test(l))) {
                const items = lines.map(l => {
                    const checked = /^\s*\[(x|X)\]/.test(l);
                    const body = escapeHtml(l.replace(/^\s*\[( |x|X)\]\s/, ''));
                    return `<li data-checked="${checked}" data-type="taskItem"><label><input type="checkbox"${checked ? ' checked="checked"' : ''}><span></span></label><div><p>${body}</p></div></li>`;
                });
                return `<ul data-type="taskList">${items.join('')}</ul>`;
            }
            if (lines.every(l => /^\s*[-*]\s/.test(l))) {
                return `<ul>${lines.map(l => `<li><p>${escapeHtml(l.replace(/^\s*[-*]\s/, ''))}</p></li>`).join('')}</ul>`;
            }
            return `<p>${lines.map(escapeHtml).join('<br>')}</p>`;
        })
        .join('');
}

export const toTask = (t: RawTask): VikunjaTask => ({
    id: t.id ?? 0,
    projectId: t.project_id ?? 0,
    ...(t.identifier === undefined || t.identifier === '' ? {} : { identifier: t.identifier }),
    title: t.title ?? '',
    description: htmlToText(t.description ?? ''),
    done: t.done === true,
    ...(realDate(t.done_at) === undefined || t.done !== true ? {} : { doneAt: realDate(t.done_at) as string }),
    ...(realDate(t.due_date) === undefined ? {} : { dueDate: realDate(t.due_date) as string }),
    ...(realDate(t.start_date) === undefined ? {} : { startDate: realDate(t.start_date) as string }),
    ...(realDate(t.end_date) === undefined ? {} : { endDate: realDate(t.end_date) as string }),
    priority: t.priority ?? 0,
    ...(t.percent_done === undefined || t.percent_done === 0 ? {} : { percentDone: t.percent_done }),
    labels: (t.labels ?? []).map(l => l.title ?? '').filter(s => s !== ''),
    assignees: (t.assignees ?? []).map(a => a.name || a.username || '').filter(s => s !== ''),
    ...(t.repeat_after === undefined || t.repeat_after === 0 ? {} : { repeatAfter: t.repeat_after }),
    favorite: t.is_favorite === true,
    ...(realDate(t.created) === undefined ? {} : { createdAt: realDate(t.created) as string }),
    ...(realDate(t.updated) === undefined ? {} : { updatedAt: realDate(t.updated) as string })
});

/** The Vikunja filter expression for a query: what the server can narrow, it does. */
export function filterOf(q: TaskQuery): string {
    const parts: string[] = [];
    if (q.done !== undefined) parts.push(`done = ${q.done}`);
    if (q.projectIds !== undefined && q.projectIds.length > 0) parts.push(`project in ${q.projectIds.join(', ')}`);
    if (q.dueBefore !== undefined) parts.push(`due_date < ${q.dueBefore.toISOString().replace(/\.\d{3}Z$/, 'Z')}`);
    if (q.labelIds !== undefined && q.labelIds.length > 0) parts.push(`labels in ${q.labelIds.join(', ')}`);
    if (q.priorityMin !== undefined) parts.push(`priority >= ${q.priorityMin}`);
    return parts.join(' && ');
}

export class VikunjaAdapter implements ServiceAdapter {
    readonly type: ServiceId = 'vikunja';
    readonly id = 'vikunja';
    readonly #http: ServiceHttp;

    readonly #projects = cached(SHORT_READ_TTL_MS, () => this.#allPages<RawProject>('/api/v1/projects?is_archived=true'));
    readonly #labels = cached(SHORT_READ_TTL_MS, () => this.#allPages<{ id?: number; title?: string }>('/api/v1/labels'));

    constructor(config: ConfigByService['vikunja'], fetchImpl: typeof fetch = fetch) {
        this.#http = new ServiceHttp(
            this.id,
            config,
            { ...apiKeyHeader('Authorization', `Bearer ${config.api_key}`), remedy: REMEDY },
            fetchImpl,
            { errorMessage: body => {
                const m = (body as { message?: unknown } | null)?.message;
                return typeof m === 'string' ? m : undefined;
            } }
        );
    }

    /** `/api/v1/info` needs no token, and says `v2.6.0`. */
    async getVersion(): Promise<string> {
        const info = await this.#http.get<{ version?: unknown }>('/api/v1/info');
        if (typeof info.version !== 'string') throw new ServiceError('UpstreamError', this.id, 'Vikunja did not report its version');
        return info.version.replace(/^v/i, '');
    }

    /** `/api/v1/info` takes no token, so it alone would pass a wrong one. */
    async testConnection(): Promise<ConnectionDiagnosis> {
        this.#projects.clear();
        return diagnoseConnection(this.id, this.type, async () => {
            await this.#http.get('/api/v1/projects?per_page=1');
            return this.getVersion();
        });
    }

    // --- reads ---

    /** Real projects only: Vikunja lists saved filters and Favorites beside them under negative ids. */
    async listProjects(): Promise<VikunjaProject[]> {
        return (await this.#projects()).filter(p => (p.id ?? 0) > 0).map(p => ({
            id: p.id ?? 0,
            title: p.title ?? '',
            ...(p.description === undefined || p.description === '' ? {} : { description: htmlToText(p.description) }),
            ...(p.parent_project_id === undefined || p.parent_project_id === 0 ? {} : { parentId: p.parent_project_id }),
            archived: p.is_archived === true
        }));
    }

    async listLabels(): Promise<VikunjaLabel[]> {
        return (await this.#labels()).map(l => ({ id: l.id ?? 0, title: l.title ?? '' })).filter(l => l.id > 0);
    }

    /** Every task the query matches, up to `MAX_PAGES` pages; `capped` says when there were more. */
    async listTasks(q: TaskQuery): Promise<{ tasks: VikunjaTask[]; capped: boolean }> {
        const params = new URLSearchParams();
        const filter = filterOf(q);
        if (filter !== '') params.set('filter', filter);
        if (q.search !== undefined && q.search !== '') params.set('s', q.search);
        params.set('sort_by', 'id');
        params.set('order_by', 'asc');
        const { rows, capped } = await this.#pages<RawTask>(`/api/v1/tasks?${params.toString()}`);
        let tasks = rows.map(toTask);
        if (q.noDueDate === true) tasks = tasks.filter(t => t.dueDate === undefined);
        return { tasks, capped };
    }

    async getTask(id: number): Promise<VikunjaTask> {
        return toTask(await this.getRawTask(id));
    }

    async getRawTask(id: number): Promise<RawTask> {
        return this.#http.get<RawTask>(`/api/v1/tasks/${id}`);
    }

    async listComments(taskId: number): Promise<VikunjaComment[]> {
        const rows = await this.#http.get<RawComment[] | null>(`/api/v1/tasks/${taskId}/comments`);
        return (rows ?? []).map(c => ({
            id: c.id ?? 0,
            author: c.author?.name || c.author?.username || '',
            text: htmlToText(c.comment ?? ''),
            ...(realDate(c.created) === undefined ? {} : { createdAt: realDate(c.created) as string })
        }));
    }

    // --- writes ---

    async createTask(projectId: number, fields: TaskFields): Promise<VikunjaTask> {
        const body: Record<string, unknown> = { title: fields.title ?? '' };
        if (fields.description !== undefined) body['description'] = textToHtml(fields.description);
        if (fields.dueDate !== undefined && fields.dueDate !== null) body['due_date'] = fields.dueDate;
        if (fields.priority !== undefined) body['priority'] = fields.priority;
        if (fields.done !== undefined) body['done'] = fields.done;
        const created = await this.#http.put<RawTask>(`/api/v1/projects/${projectId}/tasks`, body);
        return toTask(created);
    }

    /**
     * Applies `fields` to the task as it is now and sends all of it back.
     * `current` is the task the caller already read, so a preview and the write
     * it confirms agree on what they started from.
     */
    async updateTask(current: RawTask, fields: TaskFields): Promise<VikunjaTask> {
        const id = current.id ?? 0;
        const next = mergeTask(current, fields);
        const updated = await this.#http.post<RawTask>(`/api/v1/tasks/${id}`, next);
        return toTask(updated);
    }

    /**
     * Sets the task's labels to exactly `wanted`, one label at a time. Not the
     * bulk route: on 2.0.0 it refuses an API token whatever its permissions,
     * and the one-at-a-time routes answer the same on every 2.x.
     */
    async setLabels(taskId: number, current: readonly number[], wanted: readonly number[]): Promise<void> {
        for (const id of wanted) {
            if (!current.includes(id)) await this.#http.put(`/api/v1/tasks/${taskId}/labels`, { label_id: id }, true);
        }
        for (const id of current) {
            if (!wanted.includes(id)) await this.#http.delete(`/api/v1/tasks/${taskId}/labels/${id}`);
        }
    }

    async createLabel(title: string): Promise<VikunjaLabel> {
        const label = await this.#http.put<{ id?: number; title?: string }>('/api/v1/labels', { title });
        this.#labels.clear();
        return { id: label.id ?? 0, title: label.title ?? title };
    }

    async addComment(taskId: number, text: string): Promise<VikunjaComment> {
        const c = await this.#http.put<RawComment>(`/api/v1/tasks/${taskId}/comments`, { comment: textToHtml(text) });
        return { id: c.id ?? 0, author: c.author?.name || c.author?.username || '', text: htmlToText(c.comment ?? '') };
    }

    async deleteTask(id: number): Promise<void> {
        await this.#http.delete(`/api/v1/tasks/${id}`);
    }

    async createProject(title: string, description?: string, parentId?: number): Promise<VikunjaProject> {
        const p = await this.#http.put<RawProject>('/api/v1/projects', {
            title,
            ...(description === undefined ? {} : { description: textToHtml(description) }),
            ...(parentId === undefined ? {} : { parent_project_id: parentId })
        });
        this.#projects.clear();
        return { id: p.id ?? 0, title: p.title ?? title, archived: false, ...(parentId === undefined ? {} : { parentId }) };
    }

    // --- internals ---

    async #allPages<T>(path: string): Promise<T[]> {
        return (await this.#pages<T>(path)).rows;
    }

    /**
     * Reads page after page until one comes back short. Vikunja says how many
     * pages there are only in a response header, which arr-mcp's HTTP client
     * does not hand back; a short page is the same answer.
     */
    async #pages<T>(path: string): Promise<{ rows: T[]; capped: boolean }> {
        const rows: T[] = [];
        const join = path.includes('?') ? '&' : '?';
        for (let page = 1; page <= MAX_PAGES; page++) {
            const batch = (await this.#http.get<T[] | null>(`${path}${join}per_page=${PAGE_SIZE}&page=${page}`)) ?? [];
            rows.push(...batch);
            if (batch.length < PAGE_SIZE) return { rows, capped: false };
        }
        return { rows, capped: true };
    }
}

/** The task as it would be after `fields`: everything else is sent back exactly as Vikunja gave it. */
export function mergeTask(current: RawTask, fields: TaskFields): RawTask {
    const next: RawTask = { ...current };
    if (fields.title !== undefined) next.title = fields.title;
    if (fields.description !== undefined) next.description = textToHtml(fields.description);
    if (fields.dueDate !== undefined) next.due_date = fields.dueDate ?? '0001-01-01T00:00:00Z';
    if (fields.priority !== undefined) next.priority = fields.priority;
    if (fields.projectId !== undefined) next.project_id = fields.projectId;
    if (fields.done !== undefined) next.done = fields.done;
    return next;
}
