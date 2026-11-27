/**
 * The write tool: create a file, or replace its whole content.
 *
 *   path     Path to the file to write to
 *   content  Content to write to the file
 *
 * The contract: a complete file is written, an existing file is overwritten,
 * missing parent directories are created, and an existing UTF-8 BOM survives
 * even though the model never sends one.
 *
 * Adaptations, and only these: snake_case arguments, the Host's ``ctx.fs`` seam
 * for the write, and in-place publication so a watcher sees one change.
 */
import { makeFileMutation } from './fileMutation.js';
import { normalizePath } from './paths.js';
import { fileState } from './publication.js';
import { hunkDiffs, publicationNote, sanitize, textResult, WRITE_DESCRIPTION } from './shared.js';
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
        resource: actual,
    };
}
/** Build the `write` tool definition (registered under the plugin's own name). */
export function makeWriteTool({ ctx, config, tools }) {
    return {
        name: config.toolNames.write,
        description: WRITE_DESCRIPTION,
        parameters: {
            file_path: { type: 'string', required: true, description: 'Path to the file to write to.' },
            content: { type: 'string', required: true, description: 'Content to write to the file.' },
        },
        output: {
            schema: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    path: { type: 'string' },
                    operation: { type: 'string', enum: ['create', 'update'] },
                    before: { oneOf: [{ type: 'string' }, { type: 'null' }] },
                    after: { type: 'string' },
                    bytes: { type: 'number' },
                    lines: { type: 'number' },
                    published: { type: 'string' },
                },
            },
            render: (_args, value) => {
                // "Wrote file successfully: …" / "Created file successfully: …".
                const sentence = `${value.operation === 'create' ? 'Created' : 'Wrote'} file successfully: ${sanitize(String(value.path ?? ''))}`;
                const size = typeof value.bytes === 'number' ? ` (${value.bytes} bytes, ${value.lines} lines)` : '';
                const note = publicationNote(value.published);
                return textResult(note === undefined ? `${sentence}${size}` : `${sentence}${size}\n${note}`);
            },
            presentationMeta: (_args, value) => {
                // The Host renders this as the "写入 +N -M" card. A missing diff leaves
                // the row without counts, so it is computed from whatever `before` and
                // `after` the call recorded.
                let diffs = [];
                if (value.before !== null && value.before !== undefined) {
                    try {
                        diffs = hunkDiffs(value.path, String(value.before), String(value.after ?? ''));
                    }
                    catch {
                        diffs = [];
                    }
                }
                return { operation: value.operation, path: value.path, diffs };
            },
        },
        async execute(args, exec) {
            if (typeof args.file_path !== 'string' || args.file_path.trim().length === 0) {
                throw new Error('file_path must be a non-empty string');
            }
            if (typeof args.content !== 'string')
                throw new Error('content must be a string');
            const target = await resolveTarget(ctx, exec, args.file_path);
            const writeIntent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined);
            const atomic = (content) => ctx.fs.writeText(target, content, writeIntent, exec.signal);
            // Read the current text (for the BOM rule), resolve the content, commit.
            // resolve the content, commit. The whole thing holds the path lock.
            const written = await tools.withPathLock(target.absolute, async () => {
                const previous = await tools.previous(target.targetKey);
                // The state this content is published over; a file that moves on while
                // the write is in flight is reported, not silently overwritten.
                const expected = await fileState(target.actual);
                const mutation = makeFileMutation({
                    read: async () => previous,
                    write: async (_target, content) => tools.publish({ ctx, target, content, atomic, previous, expected }),
                    files: { processPath: () => target.displayPath },
                });
                const result = await mutation.writeTextPreservingBom(target, args.content);
                // Read the file back: a write that reported success but did not reach
                // the disk must fail loudly, never succeed quietly.
                const confirmed = await tools.confirm(target.actual, result.text);
                if (confirmed.ok === false) {
                    throw new Error(`write_safe reported a successful write but ${target.displayPath} does not hold the requested content. `
                        + `The disk currently holds ${confirmed.actual === undefined ? 'nothing (the file is missing)' : `${Buffer.byteLength(confirmed.actual, 'utf8')} bytes`}. `
                        + 'This usually means another process rewrote the file between the read and the write; retry the call.');
                }
                return { previous, result };
            });
            const outcome = written.result.outcome;
            ctx.emit('fs/observed', target, { kind: 'present', version: outcome?.outcome?.version ?? null }, exec);
            // This tool always knows both sides: the text it read before writing and
            // the text it wrote. Borrowing them from the publication outcome instead
            // lost them whenever the Host's own atomic write performed the publish,
            // because that path reports no before/after — which is why some rows had
            // no line counts.
            const before = written.previous ?? null;
            const after = written.result.text;
            const lines = after === '' ? 0 : after.split('\n').length;
            return {
                path: target.displayPath,
                operation: before === null ? 'create' : 'update',
                before,
                after,
                bytes: Buffer.byteLength(after, 'utf8'),
                lines,
                published: outcome?.published,
            };
        },
        presentCall(args) {
            // `generic` is the Host's plain call card; there is no `diff` card kind.
            return {
                card: 'generic',
                title: `Write ${args.file_path}`,
                kind: 'other',
                content: [{ type: 'text', text: `Write ${args.file_path}` }],
            };
        },
    };
}
