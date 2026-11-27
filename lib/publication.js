// dsh-write-tool-switch — the in-place publisher.
//
// DSH publishes a write by staging a temp file and renaming it over the
// target. The content is complete, but the rename lands as a NEW file at that
// path, and the temp directory it stages in sits inside the source tree: a
// watcher that scans the tree (Vite/chokidar) tries to watch the temp file,
// Windows refuses with EBUSY, and the dev server dies.
//
// In-place mode overwrites the existing file instead: no temp directory, no
// rename, one `change`, and the file keeps its identity.
//
// Safety, in the order it happens:
//   1. the current bytes are kept in memory before anything is truncated;
//   2. the file is truncated and the new bytes written with one call, then
//      synced - no stale tail can survive, because the file is empty before
//      the first new byte lands;
//   3. if that write fails, the previous bytes are written back;
//   4. if even the rollback fails, the caller falls back to the atomic write.
//
// A file this cannot open for writing (`EBUSY`, `EPERM`, `EACCES`) is reported
// as busy and left to the atomic write.
import { mkdir, open, readFile, stat, utimes } from 'node:fs/promises';
import { dirname } from 'node:path';
/** Identity and freshness of `path`, or undefined when it is not a regular file. */
export async function fileState(path) {
    const handle = await open(path, 'r').catch(() => undefined);
    if (handle === undefined)
        return undefined;
    try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile())
            return undefined;
        return { identity: `${info.dev}:${info.ino}`, stamp: `${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
    }
    finally {
        await handle.close().catch(() => { });
    }
}
/** Whether a failure means another process holds the file. */
export function isBusy(error) {
    const code = error?.code;
    return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY';
}
/**
 * Whether the file is marked read-only.
 *
 * Node cannot answer this on Windows: `stat().mode` reports `0o666` for a
 * read-only file, and `open(path, 'r+')` succeeds on one. Asking the platform
 * (`attrib`) is not reliable either — it mis-reports paths outside the console
 * code page. So the check is best-effort on POSIX only; on Windows it answers
 * `false`, and the caller's read-back check is what still catches a write that
 * did not land. A read-only file is therefore a known limitation, documented in
 * the README, never a silent overwrite reported as success.
 */
export async function isReadOnly(path) {
    if (process.platform === 'win32')
        return false;
    const info = await stat(path).catch(() => undefined);
    return info !== undefined && (info.mode & 0o200) === 0;
}
/**
 * Overwrite an existing file in place.
 *
 * @param path - absolute path of the file to overwrite.
 * @param content - complete next content.
 * @param expected - the `fileState` the caller computed its content from. When
 *   the file's identity or stamp changed in between, another process wrote it
 *   and this write is refused rather than silently discarding that version.
 * @returns `{ ok: true, identity, size }` on success, `{ ok: false, reason }`
 *   otherwise: `'missing'` (no regular file), `'not-a-file'`, `'busy'` (held
 *   elsewhere or marked read-only), `'stale'` (changed since `expected`),
 *   `'write-failed'` (rolled back) or `'rollback-failed'`.
 */
export async function writeInPlace(path, content, expected) {
    if (await isReadOnly(path))
        return { ok: false, reason: 'busy' };
    let handle;
    try {
        handle = await open(path, 'r+');
    }
    catch (error) {
        return { ok: false, reason: error?.code === 'ENOENT' ? 'missing' : isBusy(error) ? 'busy' : 'open-failed', error };
    }
    try {
        const info = await handle.stat({ bigint: true });
        if (!info.isFile())
            return { ok: false, reason: 'not-a-file' };
        // The staleness fence: the content was computed from `expected`, so a file
        // that moved on since then must not be overwritten with the old result.
        if (expected !== undefined) {
            const now = { identity: `${info.dev}:${info.ino}`, stamp: `${info.size}:${info.mtimeNs}:${info.ctimeNs}` };
            if (now.identity !== expected.identity || now.stamp !== expected.stamp) {
                return { ok: false, reason: 'stale' };
            }
        }
        const original = Buffer.alloc(Number(info.size));
        if (original.length > 0)
            await handle.read(original, 0, original.length, 0);
        try {
            await handle.truncate(0);
            await handle.writeFile(content, 'utf8');
            await handle.sync();
            const after = await handle.stat({ bigint: true });
            return { ok: true, identity: `${after.dev}:${after.ino}`, size: Number(after.size) };
        }
        catch (error) {
            const restored = await handle.truncate(0)
                .then(() => (original.length === 0 ? undefined : handle.write(original, 0, original.length, 0)))
                .then(() => handle.sync())
                .then(() => true)
                .catch(() => false);
            return { ok: false, reason: restored ? 'write-failed' : 'rollback-failed', error };
        }
    }
    finally {
        await handle.close().catch(() => { });
    }
}
/**
 * Publish `content` at `path`, creating the file when it does not exist.
 *
 * A missing file is created directly here (not through the backend) so that no
 * temp directory ever appears in the source tree; creation is safe because the
 * file did not exist and nothing can be lost.
 *
 * @param path - absolute path.
 * @param content - complete next content.
 * @param options - `{ touch, expected }`; `expected` is the `fileState` the
 *   content was computed from, which fences the write against an outside change.
 * @returns `{ ok, created, reason }`.
 */
export async function publishInPlace(path, content, options = {}) {
    const state = await fileState(path);
    if (state === undefined) {
        try {
            await mkdir(dirname(path), { recursive: true });
            const handle = await open(path, 'wx');
            try {
                await handle.writeFile(content, 'utf8');
                await handle.sync();
            }
            finally {
                await handle.close().catch(() => { });
            }
            return { ok: true, created: true };
        }
        catch (error) {
            return { ok: false, reason: isBusy(error) ? 'busy' : 'create-failed', error };
        }
    }
    const result = await writeInPlace(path, content, options.expected);
    if (result.ok && options.touch === true)
        await touch(path);
    return { ok: result.ok, created: false, reason: result.reason };
}
/** Read a file as UTF-8 text, or undefined when it is absent or unreadable. */
export async function readText(path) {
    return readFile(path, 'utf8').catch(() => undefined);
}
/** Stamp the file again; only used from the `touchAfterWrite` option. */
async function touch(path) {
    const now = Date.now() / 1000;
    await utimes(path, now, now).catch(() => { });
}
