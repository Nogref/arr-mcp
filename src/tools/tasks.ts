import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { DetailSchema, OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput, type DetailLevel } from '../core/shape.ts';
import type { ServiceAdapter } from '../services/types.ts';
import {
    VikunjaAdapter,
    type RawTask,
    type TaskFields,
    type TaskQuery,
    type VikunjaLabel,
    type VikunjaProject,
    type VikunjaTask,
    toTask
} from '../services/vikunja.ts';
import { chooseOne } from './chooseOne.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * The Vikunja tools: read tasks, change them, delete one.
 *
 * Dates are judged in arr-mcp's own time zone (the container's `TZ`), which is
 * where "today" means anything: a date given without a time is taken as noon
 * there, so it lands on that day whatever zone Vikunja stores it in.
 */

const fence = (value: string, field: string, maxLength?: number): string =>
    fenceText(value, { service: 'vikunja', field }, maxLength === undefined ? {} : { maxLength });

function taskAdapter(adapters: readonly ServiceAdapter[]): VikunjaAdapter {
    const vikunja = adapters.find((a): a is VikunjaAdapter => a instanceof VikunjaAdapter);
    if (vikunja === undefined) {
        throw new ServiceError('NotFound', 'vikunja', 'Vikunja is not configured', {
            remedy: 'Add Vikunja on the arr-mcp Configuration page, with its URL and an API token from Settings → API Tokens.'
        });
    }
    return vikunja;
}

const PROJECT_MATCH = {
    exact: (p: VikunjaProject, requested: string): boolean => String(p.id) === requested.trim() || p.title.toLowerCase() === requested.trim().toLowerCase(),
    loose: (p: VikunjaProject, requested: string): boolean => !/^\d+$/.test(requested.trim()) && p.title.toLowerCase().includes(requested.trim().toLowerCase())
};

const describeProject = (p: VikunjaProject): string => `${p.title} (id ${p.id}${p.archived ? ', archived' : ''})`;

const chooseProject = (projects: readonly VikunjaProject[], requested: string): VikunjaProject =>
    chooseOne(projects, requested, PROJECT_MATCH, describeProject, 'project', 'vikunja');

/**
 * Where a new task goes when no project is named: the project called Inbox,
 * which is where Vikunja itself puts one, or the only project there is.
 */
export function defaultProject(projects: readonly VikunjaProject[]): VikunjaProject {
    const open = projects.filter(p => !p.archived);
    const inbox = open.find(p => p.title.toLowerCase() === 'inbox');
    if (inbox !== undefined) return inbox;
    if (open.length === 1) return open[0] as VikunjaProject;
    throw new ServiceError('NotFound', 'vikunja', 'name the project for this task', {
        remedy: `There is no project called Inbox to default to. Projects: ${open.map(describeProject).join('; ')}.`
    });
}

/**
 * A date as Vikunja takes it. `YYYY-MM-DD` is noon local time that day; a time
 * without a zone is local; one with a zone is kept. `""` clears the date.
 */
export function parseDue(raw: string, now = new Date()): string | null {
    const value = raw.trim();
    if (value === '') return null;
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    const date = dateOnly === null ? new Date(value) : new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]), 12, 0, 0);
    if (Number.isNaN(date.getTime())) {
        throw new Error(`due_date "${raw}" is not a date. Use YYYY-MM-DD, or an ISO date and time such as 2026-12-24T18:00.`);
    }
    if (date.getFullYear() < now.getFullYear() - 50 || date.getFullYear() > now.getFullYear() + 100) {
        throw new Error(`due_date "${raw}" is outside any plausible range.`);
    }
    return date.toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** The end of the local day `days` from today: 0 is tonight. */
export function endOfDay(now: Date, days: number): Date {
    const end = new Date(now);
    end.setDate(end.getDate() + days);
    end.setHours(23, 59, 59, 999);
    return end;
}

const PRIORITY = ['unset', 'low', 'medium', 'high', 'urgent', 'do now'] as const;

/** The zone dates are judged and shown in: the container's `TZ`. */
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

/** `2026-12-12 18:00 CST`: a Vikunja time as it reads where arr-mcp runs. */
function localTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-US', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
            timeZoneName: 'short'
        })
            .formatToParts(date)
            .map(p => [p.type, p.value])
    );
    return `${parts['year']}-${parts['month']}-${parts['day']} ${parts['hour']}:${parts['minute']} ${parts['timeZoneName']}`;
}

// --- get_tasks ---

const GetTasksInput = toolInput({
    id: z.number().int().min(1).optional().describe('One task, in full, with its comments.'),
    project: z.string().min(1).optional().describe('Only tasks in this project, by name or id.'),
    search: z.string().min(1).max(250).optional().describe('Words in the title or description.'),
    status: z.enum(['open', 'done', 'all']).default('open').describe('Which tasks by state.'),
    due: z
        .enum(['overdue', 'today', 'week', 'none'])
        .optional()
        .describe('`overdue` is past due; `today` and `week` are due by tonight or within 7 days, overdue included; `none` has no due date.'),
    label: z.string().min(1).optional().describe('Only tasks carrying this label.'),
    priority_min: z.number().int().min(1).max(5).optional().describe('Only tasks at this priority or above: 1 low … 5 do now.'),
    sort: z.enum(['due', 'priority', 'created', 'updated', 'title']).default('due').describe('`due` puts the soonest first and undated last.'),
    detail: DetailSchema,
    limit: z.number().int().min(1).max(500).default(50).describe('Maximum tasks to return.'),
    offset: OffsetSchema
});

type TaskRow = Record<string, unknown> & { id: number; title: string };

const time = (iso: string | undefined): number => (iso === undefined ? Number.NaN : Date.parse(iso));

export function sortTasks(tasks: VikunjaTask[], sort: 'due' | 'priority' | 'created' | 'updated' | 'title'): VikunjaTask[] {
    const byDue = (a: VikunjaTask, b: VikunjaTask): number => {
        const x = time(a.dueDate);
        const y = time(b.dueDate);
        if (Number.isNaN(x) && Number.isNaN(y)) return a.id - b.id;
        if (Number.isNaN(x)) return 1;
        if (Number.isNaN(y)) return -1;
        return x - y || a.id - b.id;
    };
    const order: Record<typeof sort, (a: VikunjaTask, b: VikunjaTask) => number> = {
        due: byDue,
        priority: (a, b) => b.priority - a.priority || byDue(a, b),
        created: (a, b) => (time(b.createdAt) || 0) - (time(a.createdAt) || 0) || b.id - a.id,
        updated: (a, b) => (time(b.updatedAt) || 0) - (time(a.updatedAt) || 0) || b.id - a.id,
        title: (a, b) => a.title.localeCompare(b.title) || a.id - b.id
    };
    return [...tasks].sort(order[sort]);
}

function taskRow(t: VikunjaTask, projects: ReadonlyMap<number, string>, detail: DetailLevel, now: Date): TaskRow {
    const overdue = !t.done && t.dueDate !== undefined && Date.parse(t.dueDate) < now.getTime();
    const row: TaskRow = {
        id: t.id,
        ...(t.identifier === undefined ? {} : { identifier: t.identifier }),
        title: fence(t.title, 'title'),
        project: fence(projects.get(t.projectId) ?? String(t.projectId), 'project'),
        projectId: t.projectId,
        done: t.done,
        ...(t.dueDate === undefined ? {} : { dueDate: t.dueDate }),
        ...(overdue ? { overdue: true } : {}),
        priority: t.priority
    };
    if (detail === 'minimal') return row;
    Object.assign(row, {
        labels: t.labels.map(l => fence(l, 'label')),
        ...(t.repeatAfter === undefined ? {} : { repeatsEverySeconds: t.repeatAfter }),
        ...(t.description === ''
            ? {}
            : { description: detail === 'full' ? fence(t.description, 'description', 20_000) : fence(t.description, 'description', 300) })
    });
    if (detail === 'standard') return row;
    Object.assign(row, {
        ...(t.doneAt === undefined ? {} : { doneAt: t.doneAt }),
        ...(t.startDate === undefined ? {} : { startDate: t.startDate }),
        ...(t.endDate === undefined ? {} : { endDate: t.endDate }),
        ...(t.percentDone === undefined ? {} : { percentDone: t.percentDone }),
        ...(t.assignees.length === 0 ? {} : { assignees: t.assignees.map(a => fence(a, 'assignee')) }),
        favorite: t.favorite,
        ...(t.createdAt === undefined ? {} : { createdAt: t.createdAt }),
        ...(t.updatedAt === undefined ? {} : { updatedAt: t.updatedAt })
    });
    return row;
}

const taskLine = (r: TaskRow): string => {
    const facts: string[] = [`${r['project'] as string}`];
    if (r['done'] === true) facts.push('done');
    if (typeof r['dueDate'] === 'string') facts.push(`due ${localTime(r['dueDate'])}${r['overdue'] === true ? ' (overdue)' : ''}`);
    if (typeof r['priority'] === 'number' && r['priority'] > 0) facts.push(`priority ${PRIORITY[r['priority']] ?? r['priority']}`);
    if (Array.isArray(r['labels']) && r['labels'].length > 0) facts.push(`labels ${(r['labels'] as string[]).join(', ')}`);
    if (r['repeatsEverySeconds'] !== undefined) facts.push('repeats');
    return `#${r.id} ${r.title}: ${facts.join(', ')}`;
};

export async function readTasks(
    vikunja: VikunjaAdapter,
    args: {
        project?: string | undefined;
        search?: string | undefined;
        status: 'open' | 'done' | 'all';
        due?: 'overdue' | 'today' | 'week' | 'none' | undefined;
        label?: string | undefined;
        priority_min?: number | undefined;
        sort: 'due' | 'priority' | 'created' | 'updated' | 'title';
        detail: DetailLevel;
        limit: number;
        offset: number;
    },
    now = new Date()
) {
    const projects = await vikunja.listProjects();
    const names = new Map(projects.map(p => [p.id, p.title]));
    const query: TaskQuery = {};
    if (args.status !== 'all') query.done = args.status === 'done';
    if (args.project !== undefined) query.projectIds = [chooseProject(projects, args.project).id];
    if (args.search !== undefined) query.search = args.search;
    if (args.priority_min !== undefined) query.priorityMin = args.priority_min;
    if (args.label !== undefined) {
        const labels = await vikunja.listLabels();
        const label = chooseOne(
            labels,
            args.label,
            {
                exact: (l: VikunjaLabel, r: string) => l.title.toLowerCase() === r.trim().toLowerCase() || String(l.id) === r.trim(),
                loose: (l: VikunjaLabel, r: string) => l.title.toLowerCase().includes(r.trim().toLowerCase())
            },
            l => `${l.title} (id ${l.id})`,
            'label',
            'vikunja'
        );
        query.labelIds = [label.id];
    }
    if (args.due === 'overdue') query.dueBefore = now;
    else if (args.due === 'today') query.dueBefore = endOfDay(now, 0);
    else if (args.due === 'week') query.dueBefore = endOfDay(now, 7);
    else if (args.due === 'none') query.noDueDate = true;
    // A done task is not overdue, whatever its date says.
    if (args.due === 'overdue' && query.done === undefined) query.done = false;

    const { tasks, capped } = await vikunja.listTasks(query);
    const sorted = sortTasks(tasks, args.sort);
    const rows = sorted.map(t => taskRow(t, names, args.detail, now));
    const window = applyLimit(rows, args.limit, args.offset);
    return {
        ...window,
        degraded: [] as string[],
        now: now.toISOString(),
        timeZone: TIME_ZONE,
        ...(capped ? { note: 'Vikunja held more matching tasks than one read takes; narrow the query to see the rest.' } : {}),
        ...(args.detail === 'minimal'
            ? {}
            : { projects: projects.map(p => ({ id: p.id, title: fence(p.title, 'project'), ...(p.parentId === undefined ? {} : { parentId: p.parentId }), ...(p.archived ? { archived: true } : {}) })) })
    };
}

export function registerGetTasks(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_tasks',
        {
            title: 'Tasks',
            annotations: READ_ONLY,
            description:
                "Lists Vikunja tasks, open ones by default, soonest due first: narrow by `project`, `search`, `due` (overdue, today, week, none), `label` or `priority_min`. `id` returns one task in full with its comments. The answer also lists the projects, and gives `now`, the time \"overdue\" and \"today\" were judged against. Titles, descriptions and comments are fenced as untrusted data. Change a task with manage_task. Field reference: arr://docs/get_tasks.",
            inputSchema: GetTasksInput,
            outputSchema: PagedOutputSchema
        },
        async args => {
            const vikunja = taskAdapter(adapters);
            const now = new Date();
            if (args.id !== undefined) {
                const [task, comments, projects] = await Promise.all([vikunja.getTask(args.id), vikunja.listComments(args.id), vikunja.listProjects()]);
                const base = taskRow(task, new Map(projects.map(p => [p.id, p.title])), 'full', now);
                const row = {
                    ...base,
                    comments: comments.map(c => ({ id: c.id, author: fence(c.author, 'author'), text: fence(c.text, 'comment', 10_000), ...(c.createdAt === undefined ? {} : { createdAt: c.createdAt }) }))
                };
                const result = { items: [row], total: 1, returned: 1, offset: 0, truncated: false, degraded: [] as string[], now: now.toISOString(), timeZone: TIME_ZONE };
                const text = [
                    taskLine(row),
                    ...(typeof base['description'] === 'string' ? [`Description: ${base['description']}`] : []),
                    ...row.comments.map(c => `Comment by ${c.author}${c.createdAt === undefined ? '' : ` on ${c.createdAt.slice(0, 10)}`}: ${c.text}`)
                ].join('\n');
                return { content: [{ type: 'text', text }], structuredContent: result };
            }
            const result = await readTasks(vikunja, args, now);
            const what = args.status === 'all' ? 'task(s)' : `${args.status} task(s)`;
            const summary = `${result.returned} of ${result.total} ${what}${args.due === undefined ? '' : `, due: ${args.due}`}.${result.note === undefined ? '' : ` ${result.note}`}`;
            return { content: [{ type: 'text', text: listText(summary, result.items, taskLine) }], structuredContent: result };
        }
    );
}

// --- manage_task ---

const ManageTaskInput = z.object({
    action: z
        .enum(['create', 'update', 'complete', 'reopen', 'comment', 'create_project'])
        .describe('What to do. `complete` and `reopen` change only whether the task is done.'),
    id: z.number().int().min(1).optional().describe('The task, for everything but create and create_project.'),
    project: z
        .string()
        .min(1)
        .optional()
        .describe('By name or id: where a new task goes (Inbox when left out), where `update` moves one, or the parent of a new project.'),
    title: z.string().min(1).max(250).optional().describe('The title: needed to create a task or a project.'),
    description: z.string().max(20_000).optional().describe('Plain text; `- ` lines become a list and `[ ] ` lines a checklist. Replaces the description.'),
    due_date: z.string().max(40).optional().describe('YYYY-MM-DD, or an ISO date and time; "" clears it.'),
    priority: z.number().int().min(0).max(5).optional().describe('0 unset, 1 low, 2 medium, 3 high, 4 urgent, 5 do now.'),
    labels: z.array(z.string().min(1).max(250)).max(30).optional().describe("The task's labels, replacing the set; a label that does not exist yet is created. [] clears them."),
    comment: z.string().min(1).max(20_000).optional().describe('The comment, for `comment`.')
});

type ManageArgs = z.infer<typeof ManageTaskInput>;

type ManageBound =
    | { action: 'create'; projectId: number; fields: TaskFields; labelIds: number[]; newLabels: string[] }
    | { action: 'update' | 'complete' | 'reopen'; id: number; fields: TaskFields; labelIds?: number[]; newLabels?: string[]; baseUpdated: string }
    | { action: 'comment'; id: number; comment: string }
    | { action: 'create_project'; title: string; description?: string; parentId?: number };

/** Label names to ids, and the names that do not exist yet. */
async function resolveLabels(vikunja: VikunjaAdapter, names: readonly string[]): Promise<{ ids: number[]; missing: string[] }> {
    const existing = await vikunja.listLabels();
    const ids: number[] = [];
    const missing: string[] = [];
    for (const name of [...new Set(names.map(n => n.trim()))]) {
        const found = existing.find(l => l.title.toLowerCase() === name.toLowerCase());
        if (found === undefined) missing.push(name);
        else ids.push(found.id);
    }
    return { ids, missing };
}

const fieldsUsed = (args: ManageArgs): string[] =>
    (['title', 'description', 'due_date', 'priority', 'labels', 'project'] as const).filter(k => args[k] !== undefined);

function refuseFields(args: ManageArgs, allowed: readonly string[], action: string): void {
    const extra = fieldsUsed(args).filter(k => !allowed.includes(k));
    if (args.comment !== undefined && action !== 'comment') extra.push('comment');
    if (extra.length > 0) throw new Error(`\`${action}\` does not take ${extra.map(k => `\`${k}\``).join(', ')}. Send them with \`update\` instead, or leave them out.`);
}

const labelEffects = (current: readonly string[], wanted: readonly string[], missing: readonly string[]): string[] => [
    `Labels: ${current.length === 0 ? '(none)' : current.map(l => fence(l, 'label')).join(', ')} → ${wanted.length === 0 ? '(none)' : wanted.map(l => fence(l, 'label')).join(', ')}.`,
    ...(missing.length === 0 ? [] : [`Creates the label(s) ${missing.map(l => fence(l, 'label')).join(', ')}, which do not exist yet.`])
];

const dueText = (iso: string | null | undefined): string => (iso === null || iso === undefined ? '(none)' : localTime(iso));

export async function planManage(vikunja: VikunjaAdapter, args: ManageArgs, now = new Date()): Promise<WritePlan<ManageBound>> {
    const projects = await vikunja.listProjects();
    const open = projects.filter(p => !p.archived);

    if (args.action === 'create_project') {
        refuseFields(args, ['title', 'description', 'project'], 'create_project');
        if (args.title === undefined) throw new Error('`create_project` needs a `title`.');
        const parent = args.project === undefined ? undefined : chooseProject(open, args.project);
        const clash = projects.find(p => p.title.toLowerCase() === args.title?.toLowerCase() && p.parentId === parent?.id);
        if (clash !== undefined) throw new Error(`A project called ${describeProject(clash)} already exists there.`);
        return {
            target: `vikunja:project:new:${parent?.id ?? 0}/${args.title}`,
            summary: `Create the Vikunja project "${fence(args.title, 'title')}"${parent === undefined ? '' : ` inside ${fence(parent.title, 'project')}`}.`,
            effects: ['Adds an empty project.'],
            args: {
                action: 'create_project',
                title: args.title,
                ...(args.description === undefined ? {} : { description: args.description }),
                ...(parent === undefined ? {} : { parentId: parent.id })
            }
        };
    }

    if (args.action === 'create') {
        refuseFields(args, ['title', 'description', 'due_date', 'priority', 'labels', 'project'], 'create');
        if (args.title === undefined) throw new Error('`create` needs a `title`.');
        if (args.id !== undefined) throw new Error('`create` makes a new task, so it takes no `id`. To change task ' + args.id + ', use `update`.');
        const project = args.project === undefined ? defaultProject(projects) : chooseProject(open, args.project);
        const due = args.due_date === undefined ? undefined : parseDue(args.due_date, now);
        const { ids, missing } = args.labels === undefined ? { ids: [], missing: [] } : await resolveLabels(vikunja, args.labels);
        const fields: TaskFields = {
            title: args.title,
            ...(args.description === undefined ? {} : { description: args.description }),
            ...(due === undefined || due === null ? {} : { dueDate: due }),
            ...(args.priority === undefined ? {} : { priority: args.priority })
        };
        return {
            target: `vikunja:new:${project.id}`,
            summary: `Add the task "${fence(args.title, 'title')}" to ${fence(project.title, 'project')}.`,
            effects: [
                ...(due === undefined || due === null ? [] : [`Due ${dueText(due)}.`]),
                ...(args.priority === undefined || args.priority === 0 ? [] : [`Priority ${PRIORITY[args.priority]}.`]),
                ...(args.description === undefined ? [] : [`Description: ${fence(args.description, 'description', 500)}`]),
                ...(args.labels === undefined || args.labels.length === 0 ? [] : labelEffects([], args.labels, missing))
            ],
            args: { action: 'create', projectId: project.id, fields, labelIds: ids, newLabels: missing }
        };
    }

    if (args.id === undefined) throw new Error(`\`${args.action}\` needs the task's \`id\`: take it from get_tasks.`);
    const raw = await vikunja.getRawTask(args.id);
    const task = toTask(raw);
    const name = `"${fence(task.title, 'title')}" (#${task.id})`;

    if (args.action === 'comment') {
        refuseFields(args, [], 'comment');
        if (args.comment === undefined) throw new Error('`comment` needs the `comment` text.');
        return {
            target: `vikunja:${task.id}:comment`,
            summary: `Comment on the task ${name}.`,
            effects: [`Adds: ${fence(args.comment, 'comment', 1000)}`],
            args: { action: 'comment', id: task.id, comment: args.comment }
        };
    }

    if (args.action === 'complete' || args.action === 'reopen') {
        refuseFields(args, [], args.action);
        const done = args.action === 'complete';
        if (task.done === done) {
            return {
                target: `vikunja:${task.id}`,
                summary: `The task ${name} is already ${done ? 'done' : 'open'}.`,
                effects: [],
                noop: true,
                args: { action: args.action, id: task.id, fields: {}, baseUpdated: String(raw.updated ?? '') }
            };
        }
        return {
            target: `vikunja:${task.id}`,
            summary: `${done ? 'Mark' : 'Reopen'} the task ${name}${done ? ' as done' : ''}.`,
            effects:
                done && task.repeatAfter !== undefined
                    ? ['It repeats, so Vikunja moves its dates forward by one interval and keeps it open, rather than closing it.']
                    : [done ? 'Vikunja records it as done now; `reopen` undoes that.' : 'It becomes open again, with its dates as they are.'],
            args: { action: args.action, id: task.id, fields: { done }, baseUpdated: String(raw.updated ?? '') }
        };
    }

    // update
    refuseFields(args, ['title', 'description', 'due_date', 'priority', 'labels', 'project'], 'update');
    const fields: TaskFields = {};
    const effects: string[] = [];
    if (args.title !== undefined && args.title !== task.title) {
        fields.title = args.title;
        effects.push(`Title: ${fence(task.title, 'title')} → ${fence(args.title, 'title')}.`);
    }
    if (args.description !== undefined && args.description.trim() !== task.description) {
        fields.description = args.description;
        effects.push(`Description replaced: ${task.description.length} → ${args.description.length} characters. New: ${fence(args.description, 'description', 500)}`);
    }
    if (args.due_date !== undefined) {
        const due = parseDue(args.due_date, now);
        if (due !== (task.dueDate ?? null)) {
            fields.dueDate = due;
            effects.push(`Due: ${dueText(task.dueDate)} → ${dueText(due)}.`);
        }
    }
    if (args.priority !== undefined && args.priority !== task.priority) {
        fields.priority = args.priority;
        effects.push(`Priority: ${PRIORITY[task.priority] ?? task.priority} → ${PRIORITY[args.priority]}.`);
    }
    if (args.project !== undefined) {
        const target = chooseProject(open, args.project);
        if (target.id !== task.projectId) {
            fields.projectId = target.id;
            effects.push(`Moves it to ${fence(target.title, 'project')}.`);
        }
    }
    let labelIds: number[] | undefined;
    let newLabels: string[] | undefined;
    if (args.labels !== undefined) {
        const wanted = [...new Set(args.labels.map(l => l.trim()))];
        const same = wanted.length === task.labels.length && wanted.every(w => task.labels.some(l => l.toLowerCase() === w.toLowerCase()));
        if (!same) {
            const resolved = await resolveLabels(vikunja, wanted);
            labelIds = resolved.ids;
            newLabels = resolved.missing;
            effects.push(...labelEffects(task.labels, wanted, resolved.missing));
        }
    }
    const noop = effects.length === 0;
    return {
        target: `vikunja:${task.id}`,
        summary: noop ? `The task ${name} already reads as asked.` : `Update the task ${name}.`,
        effects,
        ...(noop ? { noop: true } : {}),
        args: {
            action: 'update',
            id: task.id,
            fields,
            ...(labelIds === undefined ? {} : { labelIds }),
            ...(newLabels === undefined ? {} : { newLabels }),
            baseUpdated: String(raw.updated ?? '')
        }
    };
}

/** Creates the labels that are missing, then sets the task's labels to exactly the wanted ones. */
async function applyLabels(vikunja: VikunjaAdapter, taskId: number, current: readonly number[], ids: readonly number[], missing: readonly string[]): Promise<void> {
    const created: number[] = [];
    for (const name of missing) created.push((await vikunja.createLabel(name)).id);
    await vikunja.setLabels(taskId, current, [...ids, ...created]);
}

const labelIdsOf = (raw: RawTask): number[] => (raw.labels ?? []).map(l => l.id ?? 0).filter(id => id > 0);

export async function applyManage(vikunja: VikunjaAdapter, bound: ManageBound): Promise<unknown> {
    switch (bound.action) {
        case 'create_project':
            return vikunja.createProject(bound.title, bound.description, bound.parentId);
        case 'comment':
            return vikunja.addComment(bound.id, bound.comment);
        case 'create': {
            const task = await vikunja.createTask(bound.projectId, bound.fields);
            if (bound.labelIds.length > 0 || bound.newLabels.length > 0) {
                try {
                    await applyLabels(vikunja, task.id, [], bound.labelIds, bound.newLabels);
                } catch (err) {
                    return { task, labelsFailed: err instanceof Error ? err.message : String(err) };
                }
            }
            return { task };
        }
        default: {
            // The task is read again so the write starts from what is there now;
            // one changed since the preview is refused rather than overwritten.
            const raw: RawTask = await vikunja.getRawTask(bound.id);
            if (String(raw.updated ?? '') !== bound.baseUpdated) {
                throw new ServiceError('UpstreamError', 'vikunja', `task #${bound.id} changed in Vikunja after the preview`, {
                    remedy: 'Preview the change again, so it starts from the task as it is now.'
                });
            }
            const task = Object.keys(bound.fields).length === 0 ? undefined : await vikunja.updateTask(raw, bound.fields);
            if (bound.labelIds !== undefined || bound.newLabels !== undefined) {
                await applyLabels(vikunja, bound.id, labelIdsOf(raw), bound.labelIds ?? [], bound.newLabels ?? []);
            }
            return { task: task ?? { id: bound.id } };
        }
    }
}

export function registerManageTask(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'manage_task',
        title: 'Change a task',
        description:
            'Changes Vikunja: `create` a task (Inbox unless `project` names another), `update` one (title, description, due date, priority, labels, or its project), `complete` or `reopen` it, add a `comment`, or `create_project`. Only the fields named change. Task ids come from get_tasks. Previews first; confirm to apply. Field reference: arr://docs/manage_task.',
        inputSchema: ManageTaskInput,
        service: 'vikunja',
        operation: 'manage_task',
        tier: 'safe',

        async plan(args) {
            return planManage(taskAdapter(adapters), args);
        },

        async apply(plan) {
            return applyManage(taskAdapter(adapters), plan.args as ManageBound);
        },

        applied(outcome, plan) {
            const o = outcome as { task?: { id?: number }; labelsFailed?: string; id?: number } | undefined;
            if (o?.labelsFailed !== undefined) {
                return `Partly applied. Created task #${o.task?.id ?? '?'}, but could not set its labels: ${o.labelsFailed}`;
            }
            const bound = plan.args as ManageBound;
            if (bound.action === 'create' && o?.task?.id !== undefined) return `Applied. ${plan.summary} It is task #${o.task.id}.`;
            if (bound.action === 'create_project' && o?.id !== undefined) return `Applied. ${plan.summary} Its id is ${o.id}.`;
            return undefined;
        }
    });
}

// --- delete_task ---

const DeleteTaskInput = z.object({ id: z.number().int().min(1).describe('The task, by its id from get_tasks.') });

export function registerDeleteTask(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'delete_task',
        title: 'Delete a task',
        description:
            'Deletes one Vikunja task, with its comments and attachments. Vikunja has no bin, so this cannot be undone; to keep it, manage_task `complete` it instead. Destructive tier. Previews first; confirm to delete.',
        inputSchema: DeleteTaskInput,
        service: 'vikunja',
        operation: 'delete_task',
        tier: 'destructive',

        async plan({ id }): Promise<WritePlan> {
            const vikunja = taskAdapter(adapters);
            const [task, projects] = await Promise.all([vikunja.getTask(id), vikunja.listProjects()]);
            const project = projects.find(p => p.id === task.projectId)?.title ?? String(task.projectId);
            return {
                target: `vikunja:${task.id}`,
                summary: `Delete the task "${fence(task.title, 'title')}" (#${task.id}) from ${fence(project, 'project')}.`,
                effects: [
                    `It is ${task.done ? 'done' : 'open'}${task.dueDate === undefined ? '' : `, due ${dueText(task.dueDate)}`}.`,
                    'Its comments and attachments go with it. Vikunja has no bin, so this cannot be undone.'
                ],
                args: { id: task.id }
            };
        },

        async apply(plan) {
            const { id } = plan.args as { id: number };
            await taskAdapter(adapters).deleteTask(id);
            return { deleted: id };
        }
    });
}
