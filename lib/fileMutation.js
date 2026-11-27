/**
 * File mutation: the read / prepare / write transaction for one file.
 *
 * Every transaction is serialised by resolved path, so two concurrent edits
 * to one file cannot interleave their read and write.
 *
 * The write goes through the Host's `ctx.fs` seam, so the Host's sandbox
 * fence, path rules, intents and observation events still apply.
 */
import { Bom } from './bom.js';
import { makeUnsafe } from './keyedMutex.js';
/**
 * Build the mutation service.
 *
 * The lock table is created once per service, so callers must build this
 * service once and reuse it: a per-call service would serialise nothing, and
 * two concurrent writes to one file could interleave `truncate` and
 * `writeFile` — which is how one call's text ended up in another call's file.
 *
 * @param deps - the reads and writes, bound to one plugin instance.
 */
export function makeFileMutation(deps) {
    const locks = makeUnsafe();
    const withTargetLock = (target) => (job) => locks.withLock(target.absolute)(job);
    const writeResult = (target, existed) => ({
        operation: 'write',
        target: target.absolute,
        resource: target.resource,
        existed,
    });
    const write = async (target, content) => {
        return withTargetLock(target)(async () => {
            const current = await deps.read(target);
            const existed = current !== undefined;
            const text = typeof content === 'string' ? content : new TextDecoder('utf-8', { ignoreBOM: true }).decode(content);
            await deps.write(target, text);
            return writeResult(target, existed);
        });
    };
    return {
        // Dedupe and sort the targets before acquiring, so two
        // multi-target transactions cannot deadlock on each other.
        withLock: (targets) => (job) => [...new Set(targets)].sort().reduceRight((result, target) => () => locks.withLock(target)(result), job)(),
        write,
        writeTextPreservingBom: (target, content) => withTargetLock(target)(async () => {
            const next = Bom.split(content);
            const current = await deps.read(target);
            // The BOM survives if the file already had one or the content supplies one, where
            // `current` is the file's first three bytes; a text read carries the
            // same information, so the rule is unchanged.
            const bom = (current !== undefined && Bom.split(current).bom) || next.bom;
            const text = Bom.join(next.text, bom);
            const outcome = await deps.write(target, text);
            return { ...writeResult(target, current !== undefined), bom, text, outcome };
        }),
    };
}
