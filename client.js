// dsh-write-tool-switch — settings page (browser half).
//
// Adds one section to the Settings dialog that switches which write tools are
// active:
//
//   native - the Host's own write/edit tools (their atomic write)
//   plugin - write_safe/edit_safe, which publish in place inside a NestJS
//            source scope: no temporary directory in the tree, identity kept
//
// The page talks to the host half through the plugin's own RPC channel
// (`/dsh-write-tool-switch`, mounted by `lib/channel.js`), riding the Connection
// service so the Host's own browser-trust fence still applies. A Host service
// cannot be reached by name from a browser half — what a page may call is fixed
// when the app is composed — which is why the plugin mounts its own channel.
window.__ModuleLoader__.load({
  id: 'dsh-write-tool-switch',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    // The Host's own primitives carry the diff card the built-in write/edit row
    // expands to. Reusing them is what makes plugin rows match exactly; without
    // them the row still renders, with a plain fallback body.
    let primitives
    try {
      primitives = require('@deepseek-ai/dsh-client-ui-primitives')
    } catch {
      primitives = undefined
    }

    /** The path `lib/channel.js` mounts; the methods are `getMode`/`setMode`. */
    const CHANNEL = '/dsh-write-tool-switch'

    const LABELS = {
      zh: {
        nav: '写工具',
        title: '写入文件时用哪一套工具',
        hint: '同一时刻只有一套写工具生效。切换后立即生效，不需要重启。',
        native: 'DSH 原生（原子写）',
        nativeHint: '使用 DSH 自带的 write / edit。行为与未装插件时完全一致。',
        plugin: '插件（原地写）',
        pluginHint: '使用 write_safe / edit_safe：直接改写原文件，不在源码目录生成临时文件，nest --watch、tsc --watch、Vite、nodemon 等监听器只会收到一次文件改变。',
        current: '当前生效',
        failed: '切换失败',
        unavailable: '这些写工具由 DSH 内核提供，无法从界面切换。',
        loading: '正在读取当前设置…',
      },
      en: {
        nav: 'Write tools',
        title: 'Which tool set writes files',
        hint: 'Only one set is active at a time. Switching takes effect immediately; no restart.',
        native: 'DSH built-in (atomic write)',
        nativeHint: 'Uses the Host write / edit tools, exactly as without this plugin.',
        plugin: 'Plugin (in-place write)',
        pluginHint: 'Uses write_safe / edit_safe: rewrites the file in place, stages no temporary file in the source tree, so watchers such as nest --watch, tsc --watch, Vite and nodemon see one change instead of a replacement.',
        current: 'Active',
        failed: 'Switch failed',
        unavailable: 'These write tools come from the DSH core and cannot be switched from here.',
        loading: 'Reading the current setting...',
      },
    }

    /** The language the Settings dialog is showing. */
    function language() {
      const tag = typeof navigator === 'undefined' ? '' : navigator.language ?? ''
      return tag.toLowerCase().startsWith('zh') ? 'zh' : 'en'
    }

    /** Call one method on the plugin's channel; resolves the RPC result. */
    async function call(ctx, method, args) {
      // Reaching an undeclared service is refused outright in DSH ("cannot get
      // property \"connection\" without inject"), so the plugin declares
      // `connection` in its own inject list and resolves it through `ctx.get`.
      // The optional chain keeps a Host without a Connection from throwing.
      const connection = ctx?.get?.('connection')
      if (connection === undefined || connection === null || typeof connection.rpc?.call !== 'function') {
        throw new Error('no connection')
      }
      const result = await connection.rpc.call(CHANNEL, method, { args: args ?? {} })
      if (result === null || typeof result !== 'object') throw new Error('no result')
      if (result.ok !== true) {
        throw new Error(result.error?.message ?? 'request failed')
      }
      return result.value
    }

    /** One radio-style option: label, explanation and the active marker. */
    function Option({ id, title, hint, selected, active, busy, onSelect }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'radio',
          'aria-checked': selected ? 'true' : 'false',
          disabled: busy,
          onClick: () => onSelect(id),
          style: {
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            width: '100%',
            padding: '10px 12px',
            borderRadius: 8,
            textAlign: 'left',
            cursor: busy ? 'default' : 'pointer',
            color: 'inherit',
            font: 'inherit',
            opacity: busy ? 0.6 : 1,
            border: selected
              ? '1px solid var(--dsw-alias-border-accent, #4d6bfe)'
              : '1px solid var(--dsw-alias-border-default, rgba(127,127,127,.28))',
            background: selected ? 'var(--dsw-alias-bg-accent-weak, rgba(77,107,254,.08))' : 'transparent',
          },
        },
        [
          h('span', {
            key: 'dot',
            'aria-hidden': 'true',
            style: {
              flex: '0 0 auto',
              width: 16,
              height: 16,
              marginTop: 2,
              borderRadius: '50%',
              boxSizing: 'border-box',
              border: selected ? '5px solid var(--dsw-alias-border-accent, #4d6bfe)' : '1.5px solid rgba(127,127,127,.55)',
            },
          }),
          h('span', { key: 'body', style: { display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 } }, [
            h('span', { key: 'head', style: { display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500, fontSize: 13.5 } }, [
              h('span', { key: 'label' }, title),
              active
                ? h('span', {
                  key: 'badge',
                  style: {
                    fontSize: 11,
                    fontWeight: 500,
                    padding: '0 6px',
                    lineHeight: '18px',
                    borderRadius: 999,
                    background: 'rgba(77,107,254,.16)',
                    color: 'var(--dsw-alias-border-accent, #4d6bfe)',
                  },
                }, active)
                : null,
            ]),
            h('span', { key: 'hint', style: { fontSize: 12.5, opacity: 0.68, lineHeight: 1.55 } }, hint),
          ]),
        ],
      )
    }

    /**
     * Read one field out of a tool call's arguments.
     *
     * `block.args` is a `PartialArguments` lazy reader, not a plain object: it
     * exposes `value(key)` / `text(key)` / `complete(key)` and deliberately
     * answers `undefined` for property access. Reading `args[field]` therefore
     * always missed, which is why the file name stayed blank while the call was
     * running and only appeared once `argsRaw` was complete.
     *
     * @returns the field's text, or undefined while it has not arrived.
     */
    function argOf(block, field, phase) {
      if (block === null || block === undefined) return undefined
      const stage = phase ?? ('kind' in block ? 'result' : block.phase)
      const call = stage === 'result' ? block.call : block
      const reader = call?.args
      // A finished call keeps the lazy reader on the block itself.
      const lazy = reader?.value === undefined ? block?.args : reader
      if (typeof lazy?.text === 'function') {
        const text = lazy.text(field)
        if (typeof text === 'string') return text
      }
      if (typeof lazy?.value === 'function') {
        const value = lazy.value(field)
        if (typeof value === 'string') return value
      }
      const raw = call?.argsRaw
      if (typeof raw !== 'string' || raw.length === 0) return undefined
      try {
        const value = JSON.parse(raw)?.[field]
        return typeof value === 'string' ? value : undefined
      } catch {
        return undefined
      }
    }

    /** The last path segment, so a long absolute path stays readable. */
    function fileName(path) {
      // No arguments yet is not a missing file: a preparing call simply has
      // none, and the built-in row renders nothing at all in that state rather
      // than a placeholder.
      if (typeof path !== 'string' || path.length === 0) return ''
      const parts = path.split(/[\\/]/)
      return parts[parts.length - 1] || path
    }

    /**
     * Count the changed lines for a row.
     *
     * A settled call has the exact hunks the Host recorded in `meta.diffs`. A
     * running `write_safe` has its whole content in the arguments, so its line
     * count is already known; a running `edit_safe` cannot know its neighbours
     * before it settles, so it shows no counts until then — the same reason the
     * built-in edit row waits.
     *
     * @returns `{ additions, deletions }`, or null when there is nothing to show.
     */
    function diffCounts(block, phase) {
      if (block === null || block === undefined) return null
      const stage = phase ?? ('kind' in block ? 'result' : block.phase)
      if (stage !== 'result') {
        const content = argOf(block, 'content', stage)
        if (content === undefined) return null
        return { additions: content === '' ? 0 : content.split('\n').length, deletions: 0 }
      }
      const diffs = block.meta?.diffs
      if (!Array.isArray(diffs) || diffs.length === 0) return null
      let additions = 0
      let deletions = 0
      for (const hunk of diffs) {
        const before = typeof hunk?.oldText === 'string' ? hunk.oldText.split('\n') : []
        const after = typeof hunk?.newText === 'string' ? hunk.newText.split('\n') : []
        const counts = lineCounts(before, after)
        additions += counts.additions
        deletions += counts.deletions
      }
      return { additions, deletions }
    }

    /** Lines only in `after` count as additions; lines only in `before` as deletions. */
    function lineCounts(before, after) {
      const remaining = new Map()
      for (const line of before) remaining.set(line, (remaining.get(line) ?? 0) + 1)
      let additions = 0
      for (const line of after) {
        const count = remaining.get(line) ?? 0
        if (count > 0) remaining.set(line, count - 1)
        else additions += 1
      }
      let deletions = 0
      for (const count of remaining.values()) deletions += count
      return { additions, deletions }
    }

    /**
     * Count the changed lines of a set of hunks.
     *
     * A hunk whose old side is null is a whole-file addition, so every line of
     * it is an addition and nothing was removed.
     *
     * @returns `{ additions, deletions }`, or null without hunks.
     */
    function countsOfHunks(diffs) {
      if (!Array.isArray(diffs) || diffs.length === 0) return null
      let additions = 0
      let deletions = 0
      for (const hunk of diffs) {
        const before = typeof hunk?.oldText === 'string' ? hunk.oldText.split('\n') : []
        const after = typeof hunk?.newText === 'string' ? hunk.newText.split('\n') : []
        const counts = lineCounts(before, after)
        additions += counts.additions
        deletions += counts.deletions
      }
      return { additions, deletions }
    }

    /**
     * The row classes the built-in tool row uses.
     *
     * These are the real class names from `ToolRow.module.css`, so a row built
     * here lays out with the same spacing, typography and theme tokens as the
     * built-in `write` / `edit` row instead of imitating it.
     */
    const ROW = {
      root: 'hKdVjq_root',
      row: 'hKdVjq_row',
      leading: 'hKdVjq_leading',
      title: 'hKdVjq_title',
      chevron: 'hKdVjq_chevron',
      sep: 'hKdVjq_sep',
      summary: 'hKdVjq_summary',
      fileLink: 'hKdVjq_fileLink',
      diffStat: 'hKdVjq_diffStat',
      diffAdded: 'hKdVjq_diffAdded',
      diffRemoved: 'hKdVjq_diffRemoved',
      bodyWrap: 'hKdVjq_bodyWrap',
      diffBody: 'hKdVjq_diffBody',
    }

    /**
     * One file-tool row, built the way the Host builds its own.
     *
     * The Host dispatches a tool slot with props `{ callId, toolName, phase,
     * block, openFile, cwd, home, useDisclosure, inspect }`, and its own row is
     * a `DisclosureRow` whose chevron opens the diff. Anything less — a plain
     * div with an onClick — loses the chevron and the expanded body, which is
     * exactly what a hand-rolled row looks like.
     */
    function fileRow(props, title) {
      const { block, phase, useDisclosure, toolName } = props
      const path = argOf(block, 'file_path', phase)
      const diffs = diffHunks(block, phase, path, toolName)
      const counts = countsOfHunks(diffs) ?? diffCounts(block, phase)
      // The built-in row expands whenever it has anything to show — an input or
      // an output — not only when a diff exists, and never while preparing.
      // Requiring a diff left a settled call that recorded none with no chevron.
      const hasInput = typeof block?.call?.argsRaw === 'string' && block.call.argsRaw.length > 0
      const hasOutput = Array.isArray(block?.content) && block.content.length > 0
      const expandable = phase !== 'preparing' && (diffs !== null || hasInput || hasOutput)
      const running = phase === 'start' || phase === 'preparing'
      const failed = phase === 'result' && block?.isError === true
      const disclosure = typeof useDisclosure === 'function' ? useDisclosure() : undefined
      const open = expandable && (disclosure?.expanded === true)
      const toggle = expandable && typeof disclosure?.toggle === 'function' ? disclosure.toggle : () => {}

      const name = fileName(path)
      // Nothing to name yet renders nothing at all, exactly like the built-in
      // row while its arguments are still arriving.
      const closed = name === ''
        ? null
        : h(React.Fragment, { key: 'closed' }, [
          h('span', { key: 'sep', className: ROW.sep, 'aria-hidden': true }),
          h('span', {
            key: 'file',
            className: clsx(ROW.summary, ROW.fileLink),
            title: typeof path === 'string' ? path : '',
            style: failed ? { color: 'var(--dsw-alias-state-error-primary)' } : undefined,
          }, name),
          counts === null ? null : h('span', { key: 'stat', className: ROW.diffStat }, [
            h('span', { key: 'add', className: ROW.diffAdded }, `+${counts.additions}`),
            h('span', { key: 'gap', style: { display: 'inline-block', width: 4 } }),
            h('span', { key: 'del', className: ROW.diffRemoved }, `-${counts.deletions}`),
          ]),
        ])

      // Without the Host's DisclosureRow there is no chevron to render, so the
      // row falls back to a plain header that still shows the file and counts.
      if (primitives?.DisclosureRow === undefined) {
        return h('div', { 'data-tool': props.toolName, className: ROW.root }, [
          h('div', { key: 'row', className: ROW.row, style: { display: 'flex', alignItems: 'center' } }, [
            h('span', { key: 'icon', className: ROW.leading, 'aria-hidden': 'true' }, h(ToolIcon, { key: 'glyph' })),
            h('span', { key: 'title', className: ROW.title }, title),
            closed,
          ]),
        ])
      }

      return h('div', { 'data-tool': props.toolName, className: ROW.root }, [
        h(primitives.DisclosureRow, {
          key: 'row',
          rowClassName: ROW.row,
          leadingClassName: ROW.leading,
          titleClassName: ROW.title,
          chevronClassName: ROW.chevron,
          icon: h(ToolIcon, { key: 'glyph' }),
          title,
          running,
          open,
          expandable,
          // The built-in row toggles on a click anywhere in the row, not only on
          // the chevron.
          expandOnRowClick: true,
          keepContentWhenOpen: true,
          onToggle: toggle,
          collapsedContent: closed,
        }, open ? h('div', { key: 'body', className: ROW.bodyWrap }, expandBody(diffs, block, props.t)) : null),
      ])
    }

    /**
     * The hunk to show, derived the way the Host derives it for its own tools.
     *
     * `diffCardModel` in `ui-tool` only recognises the wire names `write`,
     * `edit` and `str_replace_editor`, so a plugin tool never reaches its
     * argument-derived diff and falls back to an I/O dump. This repeats that
     * derivation here: a settled call prefers the hunks it recorded, and
     * otherwise (and always while running) uses its own arguments, which for a
     * create is the whole file.
     *
     * @returns the hunks to render, or null when there is nothing to diff.
     */
    function diffHunks(block, phase, path, tool) {
      const settled = phase === 'result'
      const recorded = settledDiffs(block, phase)
      if (recorded !== null) return recorded
      if (typeof path !== 'string' || path.length === 0) return null
      if (tool === 'write_safe') {
        const content = argOf(block, 'content', phase)
        if (typeof content !== 'string') return null
        const before = settled ? block?.before : undefined
        // A create has no prior text, so the whole file is the addition; an
        // overwrite shows the recorded sides once it settles.
        if (typeof before === 'string' && before.length > 0) {
          return [{ path, oldText: before, newText: content }]
        }
        return [{ path, oldText: null, newText: content }]
      }
      // An edit's neighbours are unknown until it settles, so it can only show
      // the recorded hunks.
      return null
    }

    /**
     * What an expanded row shows.
     *
     * The built-in row shows its diff when it has one, and otherwise the
     * recorded output, so a call that recorded no hunks still opens onto
     * something instead of an empty box.
     */
    function expandBody(diffs, block, t) {
      if (diffs !== null) return diffBody(diffs, t)
      const output = Array.isArray(block?.content)
        ? block.content.filter((item) => item?.type === 'text').map((item) => item.text).join('\n')
        : ''
      const input = typeof block?.call?.argsRaw === 'string' ? block.call.argsRaw : ''
      const rows = []
      if (input.length > 0) rows.push('▸ input', input)
      if (output.length > 0) rows.push('▸ output', output)
      return h('pre', {
        key: 'io',
        className: ROW.diffBody,
        style: { whiteSpace: 'pre-wrap', fontFamily: 'var(--ds-font-family-code)', fontSize: 12, margin: 0 },
      }, rows.join('\n'))
    }

    /**
     * The complete chrome `DiffBlock` requires.
     *
     * `DiffBlockLabels` needs the code toolbar labels plus copy/collapse/expand
     * strings; passing a partial object makes DiffBlock throw while rendering,
     * which is what a click on the diff card used to do. The slot's `t` seat
     * supplies the same keys the built-in card resolves.
     */
    function diffLabels(t) {
      const say = (key, fallback, params) => {
        try {
          const value = typeof t === 'function' ? t(key, params) : undefined
          return typeof value === 'string' && value.length > 0 ? value : fallback
        } catch {
          return fallback
        }
      }
      return {
        codeLabel: say('codeBlock.title', 'code'),
        wrapLabel: say('codeBlock.wrap', 'wrap'),
        unwrapLabel: say('codeBlock.unwrap', 'no wrap'),
        copy: say('copy', 'copy'),
        copied: say('copied', 'copied'),
        collapseAria: say('diff.collapseAria', 'collapse'),
        expandAria: (count) => say('diff.expandAria', `expand ${count} lines`, { count }),
        collapse: say('collapse', 'collapse'),
        expand: (count) => say('diff.expandRest', `${count} more lines`, { count }),
      }
    }

    /** The diff card the built-in row expands to, when the Host provides it. */
    function diffBody(diffs, t) {
      if (primitives?.DiffBlock === undefined) return fallbackDiff(diffs)
      try {
        return h(primitives.DiffBlock, {
          key: 'diff',
          diffs,
          labels: diffLabels(t),
          maxLines: 9,
          className: ROW.diffBody,
        })
      } catch {
        return fallbackDiff(diffs)
      }
    }

    /** A plain unified view, so an expanding row is never empty. */
    function fallbackDiff(diffs) {
      const rows = []
      for (const hunk of diffs) {
        const before = typeof hunk?.oldText === 'string' ? hunk.oldText.split('\n') : []
        const after = typeof hunk?.newText === 'string' ? hunk.newText.split('\n') : []
        for (const line of before) rows.push(`-${line}`)
        for (const line of after) rows.push(`+${line}`)
      }
      return h('pre', {
        key: 'diff',
        className: ROW.diffBody,
        style: { whiteSpace: 'pre-wrap', fontFamily: 'var(--ds-font-family-code)', fontSize: 12, margin: 0 },
      }, rows.join('\n'))
    }

    /**
     * The hunks a settled call recorded, or null when there is none to show.
     *
     * Only a result has `meta.diffs`; a running call has nothing to expand yet,
     * which is why the chevron appears only once the call settles.
     */
    function settledDiffs(block, phase) {
      if (block == null) return null
      const stage = phase ?? ('kind' in block ? 'result' : block.phase)
      if (stage !== 'result') return null
      const diffs = block.meta?.diffs
      return Array.isArray(diffs) && diffs.length > 0 ? diffs : null
    }

    /**
     * The pencil-in-frame glyph the built-in write and edit rows use.
     *
     * Drawn to the same 14px box so the two rows line up.
     */
    function ToolIcon() {
      return h('svg', {
        width: 14, height: 14, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.2, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block' },
      }, [
        h('path', { key: 'frame', d: 'M11.5 3H4a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V8.5' }),
        h('path', { key: 'pen', d: 'M12.6 2.4a1.2 1.2 0 0 1 1.7 1.7L9.5 8.9l-2.3.6.6-2.3z' }),
      ])
    }

    /** `clsx`-style join, without the dependency. */
    function clsx(...values) {
      return values.filter((value) => typeof value === 'string' && value.length > 0).join(' ')
    }

    /** The transcript row for `write_safe`. */
    function WriteSafeRow(props) {
      return fileRow(props, '写入')
    }

    /** The transcript row for `edit_safe`. */
    function EditSafeRow(props) {
      return fileRow(props, '编辑')
    }

    /**
     * The page component. React calls it with the slot's props, which it
     * ignores: it reaches the plugin's channel through the context that
     * `apply` closed over.
     */
    function WriteToolsPage(props) {
      void props
      const ctx = context()
      const t = LABELS[language()]
      // '' until the first answer arrives, so no option claims to be active.
      const [mode, setMode] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [unavailable, setUnavailable] = React.useState(false)

      const refresh = React.useCallback(async () => {
        try {
          const value = await call(ctx, 'getMode')
          const next = value?.mode
          if (next === 'native' || next === 'plugin') {
            setMode(next)
            setUnavailable(false)
          }
        } catch (cause) {
          if (cause?.message === 'no connection') setUnavailable(true)
        }
      }, [ctx])

      React.useEffect(() => {
        let alive = true
        const read = () => {
          if (!alive) return
          void refresh()
        }
        read()
        const timer = setInterval(read, 3000)
        return () => {
          alive = false
          clearInterval(timer)
        }
      }, [refresh])

      const choose = (next) => {
        setError('')
        setBusy(true)
        void (async () => {
          try {
            const value = await call(ctx, 'setMode', { mode: next })
            const settled = value?.mode
            if (settled === 'native' || settled === 'plugin') setMode(settled)
            setUnavailable(false)
          } catch (cause) {
            setError(`${t.failed}: ${cause?.message ?? String(cause)}`)
          } finally {
            setBusy(false)
          }
        })()
      }

      const sections = [
        h('h3', { key: 'title', style: { margin: '0 0 2px', fontSize: 14, fontWeight: 600 } }, t.title),
        h('p', { key: 'hint', style: { margin: 0, fontSize: 12.5, opacity: 0.68, lineHeight: 1.5 } }, t.hint),
      ]

      if (unavailable) {
        sections.push(h('p', { key: 'unavailable', style: { margin: 0, fontSize: 12.5, opacity: 0.68 } }, t.unavailable))
      } else {
        sections.push(
          h('div', {
            key: 'options',
            role: 'radiogroup',
            'aria-label': t.title,
            style: { display: 'flex', flexDirection: 'column', gap: 8, marginTop: 2 },
          }, [
            h(Option, {
              key: 'native',
              id: 'native',
              title: t.native,
              hint: t.nativeHint,
              selected: mode === 'native',
              active: mode === 'native' ? t.current : '',
              busy,
              onSelect: choose,
            }),
            h(Option, {
              key: 'plugin',
              id: 'plugin',
              title: t.plugin,
              hint: t.pluginHint,
              selected: mode === 'plugin',
              active: mode === 'plugin' ? t.current : '',
              busy,
              onSelect: choose,
            }),
          ]),
        )
        if (mode === '') {
          sections.push(h('p', { key: 'loading', style: { margin: 0, fontSize: 12, opacity: 0.5 } }, t.loading))
        }
      }

      if (error !== '') {
        sections.push(h('p', { key: 'error', style: { margin: 0, fontSize: 12, color: '#d9534f' } }, error))
      }

      return h('section', {
        style: { padding: '4px 0', display: 'flex', flexDirection: 'column', gap: 10 },
      }, sections)
    }

    // The plugin context is handed in by apply() and read by the page.
    let pluginContext
    function context() {
      return pluginContext
    }

    return {
      // `connection` carries the Host's own browser RPC; the page calls the
      // plugin's channel through it.
      inject: ['slots', 'connection'],
      apply(ctx) {
        pluginContext = ctx
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'write-tool-switch',
          order: 40,
          label: () => LABELS[language()].nav,
        }, WriteToolsPage))
        // The transcript row for each tool. The Host's built-in write/edit card
        // is dispatched by tool name, so a plugin tool named `write_safe` falls
        // through to the generic row. `tool.call.toolview` is the open keyed
        // slot that lets a tool own its own row instead.
        for (const [tool, Component] of [['write_safe', WriteSafeRow], ['edit_safe', EditSafeRow]]) {
          ctx.slots.inject('tool.call.toolview', () => ctx.slots.register({
            name: 'tool.call.toolview',
            key: tool,
          }, Component))
        }
      },
    }
  },
})
