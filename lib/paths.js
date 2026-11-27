// dsh-write-tool-switch — path and scope predicates.
import { isAbsolute, resolve } from 'node:path';
/** Absolute, normalized, forward-slashed form of `path`. */
export function normalizePath(path) {
    return resolve(path).replaceAll('\\', '/');
}
/** Whether `value` is a non-empty absolute path spelling. */
export function isAbsolutePath(value) {
    return typeof value === 'string' && value.length > 0 && isAbsolute(value);
}
/**
 * Whether `path` is inside one of the configured scope directories.
 * `'.'` covers the whole project.
 *
 * @param path - normalized absolute path.
 * @param projectRoot - normalized absolute project root.
 * @param scope - configured entries relative to the project root.
 * @returns whether the path is in scope.
 */
export function inScope(path, projectRoot, scope) {
    if (scope.includes('.'))
        return isUnderPath(path, projectRoot);
    return scope.some((entry) => isUnderPath(path, `${projectRoot}/${entry}`));
}
/** Case-aware "is `path` the root or under it" for the current platform. */
export function isUnderPath(path, root) {
    const caseInsensitive = process.platform === 'win32';
    const candidate = caseInsensitive ? path.toLowerCase() : path;
    const base = caseInsensitive ? root.toLowerCase() : root;
    return candidate === base || candidate.startsWith(base.endsWith('/') ? base : `${base}/`);
}
