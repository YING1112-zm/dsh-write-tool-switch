/**
 * dsh-write-tool-switch — plugin entry (host half).
 *
 * One decision drives the plugin: the write mode, chosen in the settings page
 * (or from the row's `writeMode` the first time) and defaulting to `native`.
 *
 *   native - nothing is registered and no built-in tool is touched; the Host
 *            publishes writes with its own atomic write.
 *   plugin - `write_safe` / `edit_safe` are registered,
 *            and the built-in `write` / `edit` are masked on every agent, so
 *            the plugin's own write/edit (same arguments, same matching,
 *            same error text), publishing the file in place so watchers
 *            see one change.
 *
 * There is no project detection: the switch is the whole policy.
 *
 * Switching in the page takes effect immediately, and the choice is remembered
 * for the next start through the Host storage service when one exists.
 */
import { mountChannel } from './channel.js';
import { makeUnsafe } from './keyedMutex.js';
import { createMode, restoreMode } from './mode.js';
import { createModeService } from './service.js';
import { openModeStore } from './store.js';
import { createTools } from './tools.js';
import { makeEditTool } from './edit.js';
import { makeWriteTool } from './write.js';
import { TOOL_NAMES } from './shared.js';
/** Plugin name; also the row id in the bundle patch. */
export const name = 'dsh-write-tool-switch';
/** The tool registry and the filesystem the tools publish through. */
export const inject = ['tools', 'fs'];
/** Log levels accepted by the `log` option. */
const LOG_LEVELS = new Set(['summary', 'writes', 'none']);
/** The built-in tools plugin mode replaces. */
const BUILT_IN = ['write', 'edit'];
/** Normalize the row's `config`; unknown keys are ignored so a newer patch stays readable. */
export function resolveConfig(config = {}) {
    const tools = config.tools !== null && typeof config.tools === 'object' ? config.tools : {};
    return {
        enabled: config.enabled !== false,
        writeMode: config.writeMode === 'plugin' ? 'plugin' : 'native',
        wantTouch: config.touchAfterWrite === true,
        debug: config.debug === true,
        log: LOG_LEVELS.has(config.log) ? config.log : 'summary',
        toolNames: {
            write: typeof tools.write === 'string' && tools.write.length > 0 ? tools.write : TOOL_NAMES.write,
            edit: typeof tools.edit === 'string' && tools.edit.length > 0 ? tools.edit : TOOL_NAMES.edit,
        },
    };
}
/** A logger that can never fail a tool call. */
function createLog(ctx, config) {
    const guarded = (format, args, level) => {
        try {
            ctx.logger[level](`[${name}] ${format}`, ...args);
        }
        catch {
            // Diagnostics only.
        }
    };
    return {
        debug(format, ...args) {
            if (config.debug)
                guarded(format, args, 'info');
        },
        write(format, ...args) {
            if (config.log !== 'none')
                guarded(format, args, 'info');
        },
    };
}
/** Apply the plugin. */
export function apply(ctx, rawConfig) {
    const config = resolveConfig(rawConfig);
    const log = createLog(ctx, config);
    // Written unconditionally at load: if this line never appears in the Host
    // log, the row was not mounted at all, which is a different problem from a
    // registration that failed.
    log.write('loaded (mode from config: %s)', config.writeMode);
    if (!config.enabled) {
        log.write('disabled: no tool is registered and no built-in tool is touched');
        return;
    }
    /** Whether the mode was changed in this process (the user picked one). */
    let modeTouched = false;
    const store = openModeStore(ctx, log, () => {
        // The storage domain opens asynchronously, so a remembered choice is often
        // not readable when `apply` runs. Adopt it once it is, unless the user has
        // already made a choice in this process.
        if (modeTouched)
            return;
        const remembered = store.read();
        if (remembered !== undefined && remembered !== mode.get())
            mode.set(remembered);
    });
    const mode = createMode(restoreMode(store.read(), config.writeMode), (next) => {
        modeTouched = true;
        store.write(next);
    });
    const tools = createTools({ config, mode, log });
    /** Per-path lock, so a read/match/write transaction cannot interleave. */
    const pathLocks = makeUnsafe();
    const dependencies = {
        publish: tools.publish,
        previous: tools.previous,
        confirm: tools.confirm,
        withPathLock: (absolute, job) => pathLocks.withLock(absolute)(job),
        isBusy: tools.isBusy,
    };
    /** @type {Array<() => void>} */
    const registered = [];
    /** Mask per agent, so every agent can be un-masked again. */
    const masks = new Map();
    /** Agents already alive before this plugin loaded, when the Host exposes its registry. */
    const liveAgents = () => {
        try {
            const registry = ctx.get('agents');
            const list = registry?.list?.() ?? registry?.all?.();
            return Array.isArray(list) ? list : [];
        }
        catch {
            return [];
        }
    };
    /** Apply or lift the built-in mask on one agent's context. */
    const maskAgent = (agent, on) => {
        const agentCtx = agent?.ctx;
        if (agentCtx === undefined || agentCtx === null)
            return;
        const existing = masks.get(agent);
        if (on) {
            if (existing !== undefined)
                return;
            try {
                masks.set(agent, agentCtx.tools.restrict({ deny: BUILT_IN }));
            }
            catch (error) {
                log.debug('could not mask write/edit for an agent: %s', error?.message ?? String(error));
            }
            return;
        }
        if (existing === undefined)
            return;
        masks.delete(agent);
        try {
            existing();
        }
        catch {
            // Already lifted (the agent was disposed).
        }
    };
    /** Switch the tool surface to `next`. */
    const sync = (next) => {
        for (const dispose of registered.splice(0, registered.length)) {
            try {
                dispose?.();
            }
            catch {
                // A disposer that already ran is not an error.
            }
        }
        for (const agent of [...masks.keys()])
            maskAgent(agent, false);
        if (next !== 'plugin')
            return next;
        for (const definition of [
            makeWriteTool({ ctx, config, tools: dependencies }),
            makeEditTool({ ctx, config, tools: dependencies }),
        ]) {
            try {
                registered.push(ctx.tools.register(definition));
            }
            catch (error) {
                log.write('could not register %s: %s', definition.name, error?.message ?? String(error));
            }
        }
        for (const agent of liveAgents())
            maskAgent(agent, true);
        return next;
    };
    const service = createModeService({ mode, log, tools: config.toolNames });
    // The settings page reaches the plugin through this channel, not through a
    // named Host service: what a browser half may call is fixed when the app is
    // composed, and a third-party plugin is not part of that list.
    const unmountChannel = mountChannel(ctx, {
        getMode() {
            return {
                mode: mode.get(),
                nativeTools: ['write', 'edit'],
                pluginTools: [config.toolNames.write, config.toolNames.edit],
                remembered: store.available,
            };
        },
        setMode(next) {
            const requested = String(next);
            const accepted = requested === 'native' || requested === 'plugin';
            const changed = mode.set(requested);
            log.write('write mode switched to %s', mode.get());
            return { mode: mode.get(), changed, accepted };
        },
    }, log);
    // Tools are registered directly on the plugin's own fiber, not inside an
    // effect: `ctx.effect` in this Host disposes as soon as the loading pass
    // settles, which took every registered tool with it.
    const off = mode.subscribe((next) => {
        sync(next);
        log.write('write mode switched to %s', next);
    });
    // Every agent that appears while plugin mode is active is masked too, so no
    // session ever sees both pairs of write tools.
    const offCreated = ctx.on('agent/created', (payload) => {
        if (mode.get() !== 'plugin')
            return;
        maskAgent(payload?.agent, true);
    });
    ctx.on('dispose', () => {
        off();
        offCreated?.();
        for (const dispose of registered.splice(0, registered.length))
            dispose?.();
        for (const agent of [...masks.keys()])
            maskAgent(agent, false);
        store.close();
        unmountChannel();
    });
    sync(mode.get());
    log.write('active: %s mode (write tools: %s, choice %s)', mode.get(), mode.get() === 'plugin' ? config.toolNames.write : 'built-in write/edit', store.available ? 'remembered' : 'from the row config');
    return service;
}
export default { name, inject, apply };
