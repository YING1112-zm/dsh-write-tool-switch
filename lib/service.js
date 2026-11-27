// dsh-write-tool-switch — the Host service the settings page talks to.
//
// The page cannot import this module, so the host half registers a small
// cordis service and the page reaches it through the Host's remote layer.
/** Service name the page resolves. */
export const MODE_SERVICE = 'writeToolSwitchMode';
/**
 * The live write-mode service.
 *
 * @param deps - `{ mode, log, tools }`: the preference store, a logger, and the tool names to report.
 */
export function createModeService(deps) {
    return {
        name: MODE_SERVICE,
        /** @returns `'native'` or `'plugin'` — the mode writes are published with. */
        getMode() {
            return deps.mode.get();
        },
        /**
         * Switch the write mode; the tool surface follows immediately.
         * @param next - `'native'` or `'plugin'`.
         * @returns `{ mode, changed }` with the mode now in force.
         */
        setMode(next) {
            const requested = String(next);
            const changed = deps.mode.set(requested);
            deps.log?.write?.('write mode switched to %s', deps.mode.get());
            return {
                mode: deps.mode.get(),
                changed,
                accepted: requested === 'native' || requested === 'plugin',
            };
        },
        /** @returns `{ mode, nativeTools, pluginTools }` for the settings page. */
        describe() {
            return {
                mode: deps.mode.get(),
                nativeTools: ['write', 'edit'],
                pluginTools: [deps.tools.write, deps.tools.edit],
            };
        },
        /** Called by the host half when the mode changes (kept for observability). */
        notify(next) {
            deps.log?.debug?.('mode change notified: %s', next);
            return next;
        },
    };
}
