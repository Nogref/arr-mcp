import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { ServiceError } from '../core/errors.ts';
import { fenceText } from '../core/fence.ts';
import { OffsetSchema, PagedOutputSchema, READ_ONLY, applyLimit, listText, toolInput } from '../core/shape.ts';
import type { ServiceAdapter } from '../services/types.ts';
import { WikijsAdapter, normalizePath, type WikiPage, type WikiPagePatch, type WikiRef } from '../services/wikijs.ts';
import { registerWriteTool, type WriteContext, type WritePlan } from './write.ts';

/**
 * The Wiki.js tools: find a page, read it, write it, delete it.
 *
 * Page text is the answer here rather than a field beside one, so it is fenced
 * whole (up to `max_chars`) instead of at the usual 2000 characters, and read
 * in windows. The fence escapes `<` and `>` as `<` and `>`; a write
 * that carries those escapes back, when the page itself holds none, has them
 * turned back into brackets, so a read-then-edit round trip cannot write the
 * escapes into the page.
 */

const fence = (value: string, field: string, maxLength?: number): string =>
    fenceText(value, { service: 'wikijs', field }, maxLength === undefined ? {} : { maxLength });

function wikiAdapter(adapters: readonly ServiceAdapter[]): WikijsAdapter {
    const wiki = adapters.find((a): a is WikijsAdapter => a instanceof WikijsAdapter);
    if (wiki === undefined) {
        throw new ServiceError('NotFound', 'wikijs', 'Wiki.js is not configured', {
            remedy: 'Add Wiki.js on the arr-mcp Configuration page, with its URL and a Wiki.js 2 API key or a Wiki.js 3 personal access token.'
        });
    }
    return wiki;
}

const refOf = (id: string | undefined, path: string | undefined, locale: string | undefined): WikiRef => {
    if (id !== undefined && id !== '') return { id };
    if (path !== undefined && path !== '') return { path, ...(locale === undefined ? {} : { locale }) };
    throw new Error('Give the page as `id` (from search_wiki) or as `path`.');
};

/** The fence's escapes turned back into brackets, unless the page itself holds the escapes as text. */
export function restoreAngles(text: string, original: string): string {
    if (original.includes('\\u003c') || original.includes('\\u003e')) return text;
    return text.replaceAll('\\u003c', '<').replaceAll('\\u003e', '>');
}

/** How many times `needle` occurs in `haystack`, without overlaps. */
const occurrences = (haystack: string, needle: string): number => (needle === '' ? 0 : haystack.split(needle).length - 1);

/** The lines that differ between two texts, after the lines both begin and end with. */
export function changedLines(before: string, after: string): { from: number; removed: string[]; added: string[] } {
    const a = before.split('\n');
    const b = after.split('\n');
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
        endA--;
        endB--;
    }
    return { from: start + 1, removed: a.slice(start, endA), added: b.slice(start, endB) };
}

const EXCERPT_LINES = 12;

function textEffects(before: string, after: string): string[] {
    const { from, removed, added } = changedLines(before, after);
    const out = [
        `Text: ${before.length.toLocaleString('en-US')} → ${after.length.toLocaleString('en-US')} characters; ` +
            `from line ${from}, ${removed.length} line(s) out and ${added.length} line(s) in.`
    ];
    const excerpt = (lines: string[]) =>
        lines.slice(0, EXCERPT_LINES).join('\n') + (lines.length > EXCERPT_LINES ? `\n… ${lines.length - EXCERPT_LINES} more line(s)` : '');
    if (removed.length > 0) out.push(`Removed: ${fence(excerpt(removed), 'removed')}`);
    if (added.length > 0) out.push(`Added: ${fence(excerpt(added), 'added')}`);
    return out;
}

const where = (p: { locale: string; path: string }): string => (p.locale === '' ? p.path : `${p.locale}/${p.path}`);

// --- search_wiki ---

const SearchWikiInput = toolInput({
    query: z.string().min(1).max(500).optional().describe('Words to look for. Leave out to list pages, newest change first.'),
    path: z.string().min(1).max(255).optional().describe('Only pages under this path, as `homelab` for `homelab/…`.'),
    tags: z.array(z.string().min(1)).min(1).max(20).optional().describe('Only pages carrying every one of these tags.'),
    locale: z.string().min(2).max(10).optional().describe('Only pages in this locale, as `en`.'),
    limit: z.number().int().min(1).max(200).default(25).describe('Maximum pages to return.'),
    offset: OffsetSchema
});

type SearchRow = { id: string; path: string; locale: string; title: string; description?: string; tags?: string[]; updatedAt?: string; excerpt?: string };

const searchLine = (p: SearchRow): string =>
    [
        `${p.title} (${where(p)}) id ${p.id}`,
        p.updatedAt === undefined ? '' : `, updated ${p.updatedAt.slice(0, 10)}`,
        p.tags === undefined || p.tags.length === 0 ? '' : `, tags ${p.tags.join(', ')}`,
        p.description === undefined ? '' : `: ${p.description}`
    ].join('');

export function registerSearchWiki(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'search_wiki',
        {
            title: 'Search the wiki',
            annotations: READ_ONLY,
            description:
                'Finds Wiki.js pages: by words with `query`, or without it lists pages, newest change first; `path`, `tags` and `locale` narrow either. Each row has the page `id` and `path` that get_wiki_page and save_wiki_page take. Titles and descriptions come from the wiki and are fenced as untrusted data. Field reference: arr://docs/search_wiki.',
            inputSchema: SearchWikiInput,
            outputSchema: PagedOutputSchema
        },
        async ({ query, path, tags, locale, limit, offset }) => {
            const wiki = wikiAdapter(adapters);
            const found = await wiki.search({
                ...(query === undefined ? {} : { query }),
                ...(path === undefined ? {} : { path }),
                ...(tags === undefined ? {} : { tags }),
                ...(locale === undefined ? {} : { locale }),
                limit,
                offset
            });
            const items: SearchRow[] = found.pages.map(p => ({
                id: p.id,
                path: p.path,
                locale: p.locale,
                title: fence(p.title, 'title'),
                ...(p.description === undefined ? {} : { description: fence(p.description, 'description') }),
                ...(p.tags === undefined ? {} : { tags: p.tags.map(t => fence(t, 'tag')) }),
                ...(p.updatedAt === undefined ? {} : { updatedAt: p.updatedAt }),
                ...(p.excerpt === undefined ? {} : { excerpt: fence(p.excerpt, 'excerpt') })
            }));
            const window = applyLimit(items, limit, 0, found.total);
            const result = {
                ...window,
                offset,
                truncated: offset + window.returned < found.total || offset > 0,
                degraded: [] as string[],
                generation: await wiki.generation(),
                ...(found.notes.length === 0 ? {} : { notes: found.notes })
            };
            const summary =
                `${result.returned} of ${result.total} page(s)` +
                (query === undefined ? ', newest change first.' : ` matching "${query}".`) +
                (found.notes.length === 0 ? '' : ` ${found.notes.join(' ')}`);
            return { content: [{ type: 'text', text: listText(summary, items, searchLine) }], structuredContent: result };
        }
    );
}

// --- get_wiki_page ---

const GetWikiPageInput = toolInput({
    id: z.string().min(1).optional().describe('The page id from search_wiki.'),
    path: z.string().min(1).max(2048).optional().describe('The page path, as `homelab/docker`; a pasted page URL works too.'),
    locale: z.string().min(2).max(10).optional().describe("With `path`: the page's locale, when the wiki has several."),
    max_chars: z.number().int().min(200).max(100_000).default(20_000).describe('How much of the text to return.'),
    content_offset: z.number().int().min(0).default(0).describe('Where in the text to start, for reading a long page in parts.')
});

const GetWikiPageOutput = z.looseObject({
    id: z.string(),
    path: z.string(),
    title: z.string(),
    content: z.string(),
    contentLength: z.number().int(),
    contentTruncated: z.boolean()
});

export function pageView(page: WikiPage, maxChars: number, offset: number) {
    const window = page.content.slice(offset, offset + maxChars);
    const end = offset + window.length;
    return {
        id: page.id,
        path: page.path,
        locale: page.locale,
        title: fence(page.title, 'title'),
        description: page.description === '' ? '' : fence(page.description, 'description'),
        tags: page.tags.map(t => fence(t, 'tag')),
        editor: page.editor,
        ...(page.contentType === undefined ? {} : { contentType: page.contentType }),
        published: page.published,
        ...(page.createdAt === undefined ? {} : { createdAt: page.createdAt }),
        ...(page.updatedAt === undefined ? {} : { updatedAt: page.updatedAt }),
        ...(page.author === undefined ? {} : { author: fence(page.author, 'author') }),
        // The window is cut from the page's own text, then fenced whole: the
        // fence's escapes would otherwise count against `max_chars`.
        content: window === '' ? '' : fence(window, 'content', window.length * 6 + 16),
        contentLength: page.content.length,
        contentOffset: offset,
        contentReturned: window.length,
        contentTruncated: offset > 0 || end < page.content.length
    };
}

export function registerGetWikiPage(server: McpServer, adapters: readonly ServiceAdapter[]): void {
    server.registerTool(
        'get_wiki_page',
        {
            title: 'Read a wiki page',
            annotations: READ_ONLY,
            description:
                "Reads one Wiki.js page: its text (Markdown, or whatever its `editor` writes), title, description, tags and dates. Give `id` from search_wiki, or `path`. A long page comes in windows: `contentTruncated` says there is more, and `content_offset` reads on. The text is fenced as untrusted data, with `<` and `>` escaped; save_wiki_page turns those escapes back. Field reference: arr://docs/get_wiki_page.",
            inputSchema: GetWikiPageInput,
            outputSchema: GetWikiPageOutput
        },
        async ({ id, path, locale, max_chars, content_offset }) => {
            const wiki = wikiAdapter(adapters);
            const page = await wiki.getPage(refOf(id, path, locale));
            const view = pageView(page, max_chars, content_offset);
            const range =
                view.contentTruncated && view.contentReturned > 0
                    ? ` Characters ${content_offset + 1} to ${content_offset + view.contentReturned} of ${view.contentLength}; content_offset ${content_offset + view.contentReturned} reads on.`
                    : '';
            const header =
                `${view.title} (${where(page)}) id ${page.id}, ${page.editor}, ${page.published ? 'published' : 'draft'}` +
                (page.updatedAt === undefined ? '' : `, updated ${page.updatedAt.slice(0, 10)}`) +
                (view.tags.length === 0 ? '' : `, tags ${view.tags.join(', ')}`) +
                `.${range}`;
            return { content: [{ type: 'text', text: view.content === '' ? `${header}\n(The page has no text.)` : `${header}\n${view.content}` }], structuredContent: view };
        }
    );
}

// --- save_wiki_page ---

const SaveWikiPageInput = z.object({
    id: z.string().min(1).optional().describe('The page to change, by its id from search_wiki or get_wiki_page.'),
    path: z
        .string()
        .min(1)
        .max(255)
        .optional()
        .describe('The page by path, as `homelab/docker`. A path with no page creates one, which needs `title` and `content`.'),
    locale: z.string().min(2).max(10).optional().describe("The page's locale, when the wiki has several. A new page defaults to the wiki's own."),
    title: z.string().min(1).max(255).optional().describe('The title.'),
    content: z.string().optional().describe("The whole text, replacing what is there, in the page's own format: Markdown for a new page."),
    append: z.string().min(1).optional().describe('Text to add at the end, after a blank line.'),
    edits: z
        .array(
            z.object({
                find: z.string().min(1).describe('Text that occurs exactly once in the page now.'),
                replace: z.string().describe('What it becomes; "" deletes it.')
            })
        )
        .min(1)
        .max(50)
        .optional()
        .describe('Targeted changes, applied in order before `append`.'),
    description: z.string().max(255).optional().describe('The short description under the title.'),
    tags: z.array(z.string().min(1).max(255)).max(50).optional().describe("The page's tags, replacing the set; [] clears them."),
    published: z.boolean().optional().describe('false keeps it as a draft, hidden from readers.'),
    new_path: z.string().min(1).max(255).optional().describe('Move the page to this path; its id stays the same.'),
    new_locale: z.string().min(2).max(10).optional().describe('With a move: the locale to move it to.'),
    update_links: z.boolean().default(true).describe('Wiki.js 3, with a move: rewrite links to it on other pages.')
});

type SaveArgs = z.infer<typeof SaveWikiPageInput>;

type SaveBound =
    | { mode: 'create'; path: string; locale?: string; title: string; content: string; description?: string; tags?: string[]; published?: boolean }
    | { mode: 'update'; id: string; patch: WikiPagePatch; move?: { path: string; locale?: string; updateLinks: boolean }; baseUpdatedAt?: string };

/** The page as it stands, or undefined when `path` names none yet. */
async function findPage(wiki: WikijsAdapter, args: SaveArgs): Promise<WikiPage | undefined> {
    const ref = refOf(args.id, args.path, args.locale);
    try {
        return await wiki.getPage(ref);
    } catch (err) {
        if ('path' in ref && err instanceof ServiceError && err.kind === 'NotFound') return undefined;
        throw err;
    }
}

export function newText(current: string, args: Pick<SaveArgs, 'content' | 'append' | 'edits'>): string | undefined {
    if (args.content !== undefined && (args.append !== undefined || args.edits !== undefined)) {
        throw new Error('`content` replaces the whole text, so it cannot be combined with `append` or `edits`. Send one or the other.');
    }
    if (args.content !== undefined) return restoreAngles(args.content, current);
    if (args.append === undefined && args.edits === undefined) return undefined;
    let text = current;
    for (const [i, edit] of (args.edits ?? []).entries()) {
        const find = restoreAngles(edit.find, current);
        const count = occurrences(text, find);
        if (count !== 1) {
            throw new Error(
                count === 0
                    ? `edits[${i}].find does not occur in the page${i > 0 ? ' after the edits before it' : ''}. It must match exactly, spaces and line breaks included: read the page with get_wiki_page and copy the text.`
                    : `edits[${i}].find occurs ${count} times in the page. Include more of the text around it so it matches one place.`
            );
        }
        text = text.replace(find, () => restoreAngles(edit.replace, current));
    }
    if (args.append !== undefined) {
        const tail = restoreAngles(args.append, current);
        text = text === '' ? tail : `${text.replace(/\n*$/, '')}\n\n${tail}`;
    }
    return text;
}

const sameTags = (a: readonly string[], b: readonly string[]): boolean =>
    a.length === b.length && [...a].sort().every((t, i) => t === [...b].sort()[i]);

export async function planSave(wiki: WikijsAdapter, args: SaveArgs): Promise<WritePlan<SaveBound>> {
    const generation = await wiki.generation();
    const page = await findPage(wiki, args);

    if (page === undefined) {
        const path = normalizePath(args.path ?? '');
        if (args.edits !== undefined) throw new Error(`There is no page at ${path} for \`edits\` to change. To create it, send \`title\` and \`content\`.`);
        if (args.new_path !== undefined) throw new Error(`There is no page at ${path} to move. To create one, give the path you want as \`path\`.`);
        const content = args.content ?? args.append;
        if (args.title === undefined || content === undefined) {
            throw new Error(`There is no page at ${path}. To create it, send \`title\` and \`content\`; to change an existing page, check the path with search_wiki.`);
        }
        const effects = [
            `Creates ${args.published === false ? 'a draft' : 'a published'} page at ${args.locale === undefined ? path : `${args.locale}/${path}`}, ${content.length.toLocaleString('en-US')} characters of Markdown.`,
            ...(args.tags === undefined || args.tags.length === 0 ? [] : [`Tags: ${args.tags.map(t => fence(t, 'tag')).join(', ')}.`])
        ];
        if (generation === 3) {
            effects.push('Wiki.js 3 renders Markdown in the browser, so arr-mcp renders it for the page, then asks Wiki.js to render it again where it can.');
        }
        return {
            target: `wikijs:new:${args.locale ?? ''}/${path}`,
            summary: `Create the wiki page "${fence(args.title, 'title')}" at ${path}.`,
            effects,
            args: {
                mode: 'create',
                path,
                ...(args.locale === undefined ? {} : { locale: args.locale }),
                title: args.title,
                content,
                ...(args.description === undefined ? {} : { description: args.description }),
                ...(args.tags === undefined ? {} : { tags: args.tags }),
                ...(args.published === undefined ? {} : { published: args.published })
            }
        };
    }

    const text = newText(page.content, args);
    const patch: WikiPagePatch = {};
    const effects: string[] = [];
    if (args.title !== undefined && args.title !== page.title) {
        patch.title = args.title;
        effects.push(`Title: ${fence(page.title, 'title')} → ${fence(args.title, 'title')}.`);
    }
    if (args.description !== undefined && args.description !== page.description) {
        patch.description = args.description;
        effects.push(`Description: ${page.description === '' ? '(none)' : fence(page.description, 'description')} → ${args.description === '' ? '(none)' : fence(args.description, 'description')}.`);
    }
    if (args.tags !== undefined && !sameTags(args.tags, page.tags)) {
        patch.tags = args.tags;
        effects.push(`Tags: ${page.tags.length === 0 ? '(none)' : page.tags.join(', ')} → ${args.tags.length === 0 ? '(none)' : args.tags.join(', ')}.`);
    }
    if (args.published !== undefined && args.published !== page.published) {
        patch.published = args.published;
        effects.push(args.published ? 'Publishes the page.' : 'Unpublishes the page: readers stop seeing it.');
    }
    if (text !== undefined && text !== page.content) {
        patch.content = text;
        effects.push(...textEffects(page.content, text));
        if (generation === 3) effects.push('arr-mcp renders the new Markdown for the page, then asks Wiki.js to render it again where it can.');
    }

    let move: { path: string; locale?: string; updateLinks: boolean } | undefined;
    if (args.new_path !== undefined || args.new_locale !== undefined) {
        const to = normalizePath(args.new_path ?? page.path);
        const locale = args.new_locale ?? page.locale;
        if (to !== page.path || locale !== page.locale) {
            const taken = await wiki.getPage({ path: to, locale }).then(
                found => found,
                (err: unknown) => {
                    if (err instanceof ServiceError && err.kind === 'NotFound') return undefined;
                    throw err;
                }
            );
            if (taken !== undefined && taken.id !== page.id) throw new Error(`A page already exists at ${where(taken)}: "${taken.title}" (id ${taken.id}). Pick another path.`);
            move = { path: to, ...(args.new_locale === undefined ? {} : { locale: args.new_locale }), updateLinks: args.update_links };
            effects.push(
                `Moves it from ${where(page)} to ${where({ path: to, locale })}; its id stays ${page.id}.`,
                generation === 3
                    ? args.update_links
                        ? 'Links to it on other pages are rewritten to the new path, each as a new version of that page.'
                        : 'Links to it on other pages are left pointing at the old path.'
                    : 'Wiki.js 2 does not rewrite links to it: other pages keep pointing at the old path.'
            );
        }
    }

    const noop = Object.keys(patch).length === 0 && move === undefined;
    if (Object.keys(patch).length > 0) effects.push("Wiki.js keeps the version before this in the page's history, where it can be restored.");
    return {
        target: `wikijs:${page.id}`,
        summary: noop
            ? `"${fence(page.title, 'title')}" (${where(page)}) already reads as asked.`
            : `Update the wiki page "${fence(page.title, 'title')}" (${where(page)}): ${[...Object.keys(patch), ...(move === undefined ? [] : ['path'])].join(', ')}.`,
        effects,
        ...(noop ? { noop: true } : {}),
        args: { mode: 'update', id: page.id, patch, ...(move === undefined ? {} : { move }), ...(page.updatedAt === undefined ? {} : { baseUpdatedAt: page.updatedAt }) }
    };
}

export function registerSaveWikiPage(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'save_wiki_page',
        title: 'Write a wiki page',
        description:
            'Creates a Wiki.js page, or changes one: its text (`content` replaces it, `append` adds to the end, `edits` swaps exact passages), title, description, tags or published state, or moves it with `new_path`. A `path` with no page creates one from `title` and `content`. Only what is named changes. Wiki.js keeps the previous version in the page history. Previews first, with the lines that change; confirm to save. Field reference: arr://docs/save_wiki_page.',
        inputSchema: SaveWikiPageInput,
        service: 'wikijs',
        operation: 'save_wiki_page',
        tier: 'safe',

        async plan(args) {
            return planSave(wikiAdapter(adapters), args);
        },

        async apply(plan) {
            const wiki = wikiAdapter(adapters);
            const bound = plan.args as SaveBound;
            if (bound.mode === 'create') {
                const { mode: _m, ...input } = bound;
                return wiki.createPage(input);
            }
            // The text first, then the move, so an edit never lands on a page already gone from its old path.
            const result = Object.keys(bound.patch).length === 0 ? { id: bound.id, notes: [] as string[] } : await wiki.updatePage(bound.id, bound.patch);
            if (bound.move === undefined) return result;
            const moved = await wiki.movePage(bound.id, bound.move.path, {
                ...(bound.move.locale === undefined ? {} : { locale: bound.move.locale }),
                updateLinks: bound.move.updateLinks
            });
            return { ...result, notes: [...result.notes, ...moved.notes] };
        },

        applied(outcome, plan) {
            const o = outcome as { id?: string; path?: string; locale?: string; notes?: string[] } | undefined;
            const notes = o?.notes ?? [];
            const id = o?.id === undefined || o.id === '' ? '' : ` Page id ${o.id}.`;
            return `Applied. ${plan.summary}${id}${notes.length === 0 ? '' : ` ${notes.join(' ')}`}`;
        }
    });
}

// --- delete_wiki_page ---

const DeleteWikiPageInput = z.object({
    id: z.string().min(1).optional().describe('The page id from search_wiki.'),
    path: z.string().min(1).max(255).optional().describe('The page path, as `homelab/old-notes`.'),
    locale: z.string().min(2).max(10).optional().describe("With `path`: the page's locale.")
});

export function registerDeleteWikiPage(server: McpServer, context: WriteContext, adapters: readonly ServiceAdapter[]): void {
    registerWriteTool(server, context, {
        name: 'delete_wiki_page',
        title: 'Delete a wiki page',
        description:
            'Deletes one Wiki.js page, by `id` or `path`. On Wiki.js 3 it goes to the recycle bin, where an administrator can restore it; on Wiki.js 2 there is no bin. Destructive tier. Previews first; confirm to delete.',
        inputSchema: DeleteWikiPageInput,
        service: 'wikijs',
        operation: 'delete_wiki_page',
        tier: 'destructive',

        async plan({ id, path, locale }): Promise<WritePlan> {
            const wiki = wikiAdapter(adapters);
            const page = await wiki.getPage(refOf(id, path, locale));
            const generation = await wiki.generation();
            return {
                target: `wikijs:${page.id}`,
                summary: `Delete the wiki page "${fence(page.title, 'title')}" (${where(page)}).`,
                effects: [
                    `Removes ${page.content.length.toLocaleString('en-US')} characters of text${page.tags.length === 0 ? '' : ` tagged ${page.tags.join(', ')}`}.`,
                    generation === 3
                        ? 'Wiki.js 3 moves it to the recycle bin, where an administrator can restore it.'
                        : 'Wiki.js 2 has no recycle bin: the page cannot be brought back from arr-mcp or the Wiki.js interface.'
                ],
                args: { id: page.id }
            };
        },

        async apply(plan) {
            await wikiAdapter(adapters).deletePage((plan.args as { id: string }).id);
            return { deleted: (plan.args as { id: string }).id };
        }
    });
}
