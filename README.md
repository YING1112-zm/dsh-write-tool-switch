# dsh-write-tool-switch

Switch which write tools a DeepSeek Harness agent uses.

The default set is the Harness built-in `write` and `edit`. The alternative set is
`write_safe` and `edit_safe`, which take the same arguments and do the same job,
with one change: they publish the file **in place** instead of staging a
temporary file and renaming over it.

## Why in-place matters

The Harness publishes a write by creating a temporary file beside the target and
renaming it into place. That is the right default: a crash mid-write never leaves
a half-written file. But it has a cost on a machine where another process is
watching the tree.

```
target/            .target.ts.<pid>.<uuid>.tmpdir/     rename over
   └ a.ts    ←→           └ a.ts.tmp                 →  a.ts (new file)
```

A watcher sees all of it. On Windows, a watcher that tries to watch the temporary
file often cannot, and the watcher process dies:

```
Error: EBUSY: resource busy or locked,
       watch '...src\api\.scheduling.ts.42188...tmpdir\scheduling.ts.tmp'
```

An in-place write has neither the temporary file nor the rename: the watcher
receives one `change` for a file that kept its identity.

| | Built-in (atomic) | Plugin (in place) |
|---|---|---|
| watcher events | `rename, rename, change` | `change` |
| file identity | replaced | kept |
| temporary file in the tree | yes | no |
| recovery from a crash mid-write | automatic | the write is refused, never half-applied |

This is worth turning on when something watches your source tree: `nest start
--watch`, `tsc --watch`, Vite, webpack, nodemon, `ts-node-dev`, or an editor that
re-indexes on change. It is ordinary code editing in every other case — the
built-in tools already behave correctly.

## Install

```sh
dsh plugin --profile <profile> add dsh-write-tool-switch
```

Restart the Harness once. The plugin row comes from the bundle's own patch, and
the page appears at **Settings → Write tools**.

A fresh install starts in plugin mode. Switch back at any time; the choice takes
effect immediately and is remembered across restarts.

## What the tools do

### `write_safe` — `file_path`, `content`

Writes a complete file, creating missing parent directories. An existing UTF-8
BOM is kept even though the model never sends one, and a file never ends up with
two.

### `edit_safe` — `file_path`, `old_string`, `new_string`, `replace_all`

Finds and replaces literal text. Matching is deliberately forgiving, tried in
this order:

1. **exact** — against an LF view, so a model sending `\n` matches a CRLF file
2. **typographic fold** — curly quotes, dashes and non-breaking spaces match ASCII
3. **per-line trailing whitespace** — indentation and line-end whitespace may differ

Untouched regions keep their own line endings, and inserted lines take the ending
of the line they replace. By default the search text must be unique; a second
match fails unless `replace_all` is set. On a miss the error lists the closest
lines with numbers, so the next attempt can succeed without rereading the file.

Both tools return what they did — path, byte count, line count, and a diff — so
the result can be checked without opening the file.

## Safety

- **Read-back confirmation.** After writing, the file is read again and compared
  byte for byte. A write that did not reach the disk is reported as an error, not
  as a success. A read that cannot happen is not an error: the write already
  landed.
- **Version fence.** A write carries the file state (device, inode, size,
  nanosecond mtime and ctime) from the moment its content was read. If the file
  moved on in between, the write is refused and the edit recomputed, up to three
  times, instead of discarding the newer version.
- **Serialised per path.** Read, match and publish happen under one lock per
  path, so two concurrent calls cannot interleave.
- **Fallback, not a failure.** A file another process holds is reported busy and
  published with the Harness atomic write, which is always available.

## Limitations

- **The Windows read-only attribute is not preserved.** Node cannot read that
  attribute (`stat().mode` reports `0o666` for a read-only file and `open('r+')`
  succeeds), so a read-only file can be overwritten. The read-back still catches
  a write that failed.
- **A watcher that already died stays dead.** This plugin prevents the crash; it
  cannot restart a watcher process that stopped before it was installed.
- **No formatter is run.** What the model wrote is what reaches the disk.
- **The in-place path is the plugin's own code.** It bypasses the Harness
  per-target lock and version token, which is why the plugin reimplements an
  equivalent fence and confirmation above.

## Configuration

The row's `writeMode` is the mode used the first time. After that the settings
page wins.

```yaml
- id: write-tool-switch
  config:
    enabled: true
    writeMode: plugin        # plugin | native
    touchAfterWrite: false   # stamp the file again after an in-place write
    tools:                   # override the two tool names
      write: write_safe
      edit: edit_safe
    log: summary             # summary | writes | none
    debug: false
```

## Uninstall

```sh
dsh plugin --profile <profile> remove dsh-write-tool-switch
```

Remove the `- id: write-tool-switch` block from the profile's `cordis.patch.yml`
if you added one, then restart. The built-in `write` and `edit` come back
immediately.

## Repository layout

`
src/            TypeScript sources (the implementation)
client.js       browser half: the Settings page and the transcript rows
lib/            build output, shipped as-is so installing needs no toolchain
tests/          unit tests, the render test, and the wire-safety checks
scripts/        build, verify and pack
locale/         Plugin Manager title and description
docs/           the single feature image and its document
icon.svg        plugin icon
cordis.patch.yml  the plugin row this bundle inserts
`

## Development

Source is TypeScript under `src/`. `lib/` is committed so that installing the
package needs no compiler; rebuild it after changing `src/`, and commit both
together.

```sh
node scripts/build.mjs    # src/ -> lib/
node scripts/verify.mjs   # build + syntax + unit tests + settings page render
node scripts/pack.mjs     # verify, then pack into D:/dsh-plugins/dist/
```

The test suite covers the wire boundary (every returned value must survive the
Host's lossless-JSON check), line-ending handling, the version fence, concurrent
writes, and the transcript card.

## License

0BSD — use it for anything, with or without attribution.
