/**
 * The edit tool: find exact text and replace it.
 *
 * The contract the model sees:
 *
 *   path        File to edit
 *   oldString   Exact text to find and replace
 *   newString   Text to replace oldString with (must differ from oldString)
 *   replaceAll  Replace every occurrence; when false oldString must match once
 *
 * The order of checks is what makes the errors useful: identical strings,
 * then an empty search, then read, then match, then ambiguity, then "no
 * change", then write.
 *
 * Adaptations, and only these:
 *  - arguments arrive snake_case (``file_path``, ``old_string``, …) because that is
 *    what the Host's model-facing schema uses; they are renamed here.
 *  - the write goes through ``ctx.fs`` (the Host's seam), so the Host's sandbox
 *    fence, intents and observation events still run.
 *  - the matched text is published through ``tools.publish``, which in plugin mode
 *    writes the file in place instead of staging a temp file.
 */
import { applyEdit, editFailureMessage } from './match.js';
import { normalizePath } from './paths.js';
import { fileState } from './publication.js';
import { EDIT_DESCRIPTION, hunkDiffs, publicationNote, textResult } from './shared.js';
import { StaleWriteError } from './tools.js';
/** Resolve the session directory, when the Host exposes one. */
async function sessionCwd(ctx, exec) {
    try {
        const workingDirectory = ctx.get?.('workingDirectory');
        if (workingDirectory === undefined || workingDirectory === null || exec?.agent === undefined)
            return undefined;
        return await workingDirectory.ensure(exec.agent, exec.signal);
    }
    catch {
        return undefined;
    }
}
/** Resolve a model-supplied path the way the built-in tools resolve it. */
async function resolveTarget(ctx, exec, filePath) {
    const cwd = await sessionCwd(ctx, exec);
    const target = await ctx.fs.resolve(filePath, { ...(cwd === undefined ? {} : { cwd }), signal: exec.signal });
    // `targetKey` is the file's realpath on the Host, which is both the identity
    // used for locking and the path this plugin reads and writes directly.
    const actual = normalizePath(target.targetKey ?? target.displayPath ?? filePath);
    return {
        targetKey: actual,
        displayPath: ctx.fs.processPath(target),
        absolute: actual,
        actual,
    };
}
/** The outcome without the backend's version, which only the observation event keeps. */
function withoutVersion(outcome) {
    const { version, ...rest } = outcome ?? {};
    void version;
    return rest;
}
/**
 * A unified diff between two texts.
 *
 * `patch` is a unified diff, so it carries no stray carriage returns and reads
 * the same in any client. Counting added and removed lines here keeps this free
 * of a diff package: counting added and removed lines is enough here.
 */
function fileDiff(file, before, after) {
    const beforeLines = before.split('\n');
    const afterLines = after.split('\n');
    // The common prefix and suffix bound the changed region; everything between
    // them is the hunk. This is enough for a tool result, where the two texts
    // differ in one place.
    const prefix = (() => {
        let count = 0;
        while (count < beforeLines.length && count < afterLines.length && beforeLines[count] === afterLines[count])
            count++;
        return count;
    })();
    const suffix = (() => {
        let count = 0;
        while (count < beforeLines.length - prefix
            && count < afterLines.length - prefix
            && beforeLines[beforeLines.length - 1 - count] === afterLines[afterLines.length - 1 - count])
            count++;
        return count;
    })();
    const removed = beforeLines.slice(prefix, beforeLines.length - suffix);
    const added = afterLines.slice(prefix, afterLines.length - suffix);
    const context = 3;
    const from = Math.max(0, prefix - context);
    const beforeEnd = Math.min(beforeLines.length, beforeLines.length - suffix + context);
    const afterEnd = Math.min(afterLines.length, afterLines.length - suffix + context);
    const rows = [
        `--- ${file}`,
        `+++ ${file}`,
        `@@ -${from + 1},${Math.max(1, beforeEnd - from)} +${from + 1},${Math.max(1, afterEnd - from)} @@`,
        ...beforeLines.slice(from, prefix).map((line) => ` ${line.replace(/\r$/, '')}`),
        ...removed.map((line) => `-${line.replace(/\r$/, '')}`),
        ...added.map((line) => `+${line.replace(/\r$/, '')}`),
        ...beforeLines.slice(beforeLines.length - suffix, Math.min(beforeLines.length, beforeLines.length - suffix + context)).map((line) => ` ${line.replace(/\r$/, '')}`),
    ];
    return { file, patch: `${rows.join('\n')}\n`, additions: added.length, deletions: removed.length };
}
/** Build the `edit` tool definition (registered under the plugin's own name). */
export function makeEditTool({ ctx, config, tools }) {
    return {
        name: config.toolNames.edit,
        description: EDIT_DESCRIPTION,
        parameters: {
            file_path: { type: 'string', required: true, description: 'File to edit, resolved by the filesystem backend.' },
            old_string: { type: 'string', required: true, description: 'Exact text to find and replace.' },
            new_string: { type: 'string', required: true, description: 'Text to replace oldString with (must differ from oldString).' },
            replace_all: {
                type: 'boolean',
                description: 'Whether to replace every occurrence of oldString. When false, oldString must match exactly once. Defaults to false.',
            },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string', description: 'Canonical absolute path in the filesystem execution world.' },
                    before: { type: 'string' },
                    after: { type: 'string' },
                    replacements: { type: 'number' },
                    // Metadata: a unified diff of what changed, so a match in a long file
                    files: {
                        type: 'array',
                        items: {
                            type: 'object',
                            additionalProperties: false,
                            properties: {
                                file: { type: 'string' },
                                patch: { type: 'string' },
                                additions: { type: 'number' },
                                deletions: { type: 'number' },
                            },
                        },
                    },
                    published: { type: 'string' },
                },
            },
            render: (args, value) => {
                // The model-facing sentence.
                const count = value.replacements;
                const sentence = `Edited ${value.path} (${count} replacement${count === 1 ? '' : 's'})`;
                const note = publicationNote(value.published);
                return textResult(note === undefined ? sentence : `${sentence}\n${note}`);
            },
            presentationMeta: (_args, value) => {
                // The Host renders this as the "编辑 +N -M" card. A missing diff leaves
                // the row without counts, so it is computed defensively.
                let diffs = [];
                try {
                    diffs = hunkDiffs(value.path, String(value.before ?? ''), String(value.after ?? ''));
                }
                catch {
                    diffs = [];
                }
                return { path: value.path, diffs };
            },
        },
        async execute(args, exec) {
            // The pre-checks, in the order that makes the errors useful.
            if (typeof args.old_string !== 'string' || args.old_string.length === 0) {
                throw new Error('oldString must not be empty. Use write to create or overwrite a file.');
            }
            if (typeof args.new_string !== 'string')
                throw new Error('newString must be a string');
            if (args.old_string === args.new_string)
                throw new Error('No changes to apply: oldString and newString are identical.');
            if (typeof args.file_path !== 'string' || args.file_path.trim().length === 0) {
                throw new Error('file_path must be a non-empty string');
            }
            const target = await resolveTarget(ctx, exec, args.file_path);
            const previous = await tools.previous(target.targetKey);
            const policy = { oldString: args.old_string, newString: args.new_string, replaceAll: args.replace_all ?? false };
            const editIntent = await ctx.waterfall('fs/edit-intent', target, exec, () => undefined);
            const atomic = (content) => ctx.fs.editText(target, { ...policy, newString: content }, editIntent, exec.signal);
            if (previous === undefined) {
                // The backend produces its own error for a missing or binary file.
                const outcome = await atomic(args.new_string);
                ctx.emit('fs/observed', target, { kind: 'present', version: outcome?.version ?? null }, exec);
                return { path: target.displayPath, ...withoutVersion(outcome), replacements: 0, published: 'atomic' };
            }
            // Read, match and publish as one transaction on this path, so two
            // concurrent edits cannot interleave. The write is
            // fenced on the state the match was computed from: if the file moved on
            // in between (a formatter, the compiler, another tool), the whole read and
            // match runs again rather than writing the now-stale result.
            const edited = await tools.withPathLock(target.absolute, async () => {
                let lastError;
                for (let attempt = 0; attempt < 3; attempt++) {
                    const source = (await tools.previous(target.targetKey)) ?? previous;
                    const expected = await fileState(target.actual);
                    const match = applyEdit(source, args.old_string, args.new_string, args.replace_all === true);
                    if (match.ok === false)
                        throw new Error(editFailureMessage(target.displayPath, match));
                    try {
                        const { outcome, published } = await tools.publish({
                            ctx,
                            target,
                            content: match.content,
                            atomic,
                            previous: source,
                            expected,
                            source,
                        });
                        // A write that reported success but did not reach the disk must fail
                        // loudly, never succeed quietly.
                        const confirmed = await tools.confirm(target.actual, match.content);
                        if (confirmed.ok === false) {
                            throw new Error(`edit_safe matched and prepared the edit but ${target.displayPath} does not hold the result afterwards. `
                                + 'Another process rewrote the file during the call; retry the edit.');
                        }
                        return { source, content: match.content, replacements: match.replacements, outcome, published };
                    }
                    catch (error) {
                        if (!(error instanceof StaleWriteError))
                            throw error;
                        lastError = error;
                    }
                }
                throw new Error(`${target.displayPath} kept changing while edit_safe prepared the change (3 attempts). `
                    + 'A formatter or watcher is rewriting it; retry once it settles.');
            });
            ctx.emit('fs/observed', target, { kind: 'present', version: edited.outcome?.version ?? null }, exec);
            return {
                path: target.displayPath,
                before: edited.source,
                after: edited.content,
                replacements: edited.replacements,
                // Metadata: a unified diff of what changed, so a match in a long file
                // comment or a duplicate is visible without rereading the file.
                files: [fileDiff(target.displayPath, edited.source, edited.content)],
                published: edited.published,
            };
        },
        presentCall(args) {
            // `generic` is the Host's plain call card; there is no `diff` card kind.
            return {
                card: 'generic',
                title: `Edit ${args.file_path}`,
                kind: 'other',
                content: [{ type: 'text', text: `Edit ${args.file_path}` }],
            };
        },
    };
}
