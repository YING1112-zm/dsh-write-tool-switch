// dsh-write-tool-switch — the remembered write mode.
//
// The Host storage hub (`ctx.storage`) exposes mounted data forms, and the
// domain form (`storage.domain`) holds schema-validated records that survive a
// restart. This module wraps that one value: which write mode the user picked
// in the settings page. When the Host has no storage (or no domain form), every
// call here degrades to "no memory" and the row's `writeMode` decides.
/** The domain this plugin opens; its name segment matches the plugin's scope. */
export const MODE_DOMAIN = 'dsh_write_tool_switch';
/** The one table inside that domain. */
const MODE_TABLE = 'settings';
/** The record key holding the mode. */
const MODE_KEY = 'writeMode';
/**
 * The storage domain used when the Host's domain form did not mount.
 * @returns a spec declared the way `defineDomain` declares one.
 */
function modeSpec() {
    return {
        name: MODE_DOMAIN,
        version: 1,
        tables: {
            [MODE_TABLE]: {
                // A zod schema: the one accepted value is `{ mode: 'native' | 'plugin' }`.
                valueSchema: {
                    parse(value) {
                        if (value === null || typeof value !== 'object')
                            throw new Error('the record must be an object');
                        if (value.mode !== 'native' && value.mode !== 'plugin')
                            throw new Error(`unknown mode '${String(value.mode)}'`);
                        return { mode: value.mode };
                    },
                },
            },
        },
    };
}
/**
 * Open the mode domain, when the Host can hold one.
 *
 * @param ctx - the plugin context.
 * @param log - the plugin logger.
 * @param onReady - called once the domain is open, so the caller can adopt the
 *   remembered value that was not readable at start.
 * @returns `{ read, write, close }`; `read` never throws and `write` never throws.
 */
export function openModeStore(ctx, log, onReady) {
    let domain;
    // A choice made before the domain finished opening must not be lost: it is
    // kept here and written as soon as the handle arrives. Without this, a page
    // that switches early looks remembered until the next start reads the old
    // value back.
    let pending;
    const attach = (handle) => {
        domain = handle;
        if (pending !== undefined) {
            const mode = pending;
            pending = undefined;
            try {
                const write = handle?.table?.(MODE_TABLE)?.put?.(MODE_KEY, { mode });
                if (write !== null && typeof write === 'object' && typeof write.then === 'function') {
                    write.then(undefined, (error) => log?.debug?.('write mode not remembered: %s', error?.message ?? String(error)));
                }
            }
            catch (error) {
                log?.debug?.('write mode not remembered: %s', error?.message ?? String(error));
            }
        }
        try {
            onReady?.();
        }
        catch (error) {
            log?.debug?.('after storage open: %s', error?.message ?? String(error));
        }
    };
    try {
        const facility = ctx.get('storageDomain') ?? (() => {
            try {
                return ctx.get('storage')?.domain;
            }
            catch {
                return undefined;
            }
        })();
        if (facility !== undefined && typeof facility.open === 'function') {
            const opened = facility.open(modeSpec());
            if (opened !== null && typeof opened === 'object' && typeof opened.then === 'function') {
                opened.then(attach, (error) => {
                    log?.debug?.('write-mode domain could not open: %s', error?.message ?? String(error));
                });
            }
            else {
                attach(opened);
            }
        }
    }
    catch (error) {
        log?.debug?.('no storage domain: %s', error?.message ?? String(error));
    }
    const table = () => {
        try {
            return domain?.table?.(MODE_TABLE);
        }
        catch {
            return undefined;
        }
    };
    return {
        /** Whether the Host gave this plugin a durable domain. */
        get available() {
            return domain !== undefined;
        },
        /** The remembered mode, or `undefined` when none is stored (or storage is missing). */
        read() {
            try {
                const record = table()?.get?.(MODE_KEY);
                const mode = record?.mode;
                return mode === 'native' || mode === 'plugin' ? mode : undefined;
            }
            catch {
                return undefined;
            }
        },
        /**
         * Remember `mode`. Writes are durable before they resolve; a failure is
         * logged and swallowed because the in-memory switch already happened.
         */
        write(mode) {
            // The domain opens asynchronously; hold the choice until it is there.
            if (domain === undefined) {
                pending = mode;
                return;
            }
            try {
                const write = table()?.put?.(MODE_KEY, { mode });
                if (write !== null && typeof write === 'object' && typeof write.then === 'function') {
                    write.then(undefined, (error) => log?.debug?.('write mode not remembered: %s', error?.message ?? String(error)));
                }
            }
            catch (error) {
                log?.debug?.('write mode not remembered: %s', error?.message ?? String(error));
            }
        },
        /** Release the domain (the caller owns the handle). */
        close() {
            try {
                const closing = domain?.close?.();
                if (closing !== null && typeof closing === 'object' && typeof closing.then === 'function') {
                    closing.then(undefined, () => undefined);
                }
            }
            catch {
                // Shutting down anyway.
            }
            domain = undefined;
        },
    };
}
