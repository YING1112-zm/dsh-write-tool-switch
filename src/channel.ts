/**
 * The plugin's own RPC channel.
 *
 * The settings page cannot reach a Host service by name: what a browser half may
 * call is fixed at build time by the app's remote assembly, and a third-party
 * plugin is not part of it. So the plugin mounts its own HTTP channel instead,
 * the same way `dsh-any-background` and the Host's own `/api` transport do:
 * `webServer.register()` under a path of the plugin's own, guarded by the
 * Connection service's Host/Origin fence.
 *
 * Wire shape (the same envelope the Host's own client RPC uses):
 *
 *   POST /dsh-write-tool-switch/<method>
 *   { type: 'client-request', rpcId, method, payload: { args } }
 *   -> { type: 'server-response', rpcId, result: { ok: true, value } }
 *      { type: 'server-response', rpcId, result: { ok: false, error } }
 */

/** The path prefix this plugin owns; nothing else is mounted under it. */
export const RPC_CHANNEL = '/dsh-write-tool-switch'

/** Largest request body the channel accepts; the payloads here are tiny. */
const BODY_MAX = 64 * 1024

/** The minimal logger this module reports through. */
export interface ChannelLog {
  debug(format: string, ...args: unknown[]): void
  write(format: string, ...args: unknown[]): void
}

/** What the channel may ask of the plugin. */
export interface ChannelHandlers {
  getMode(): unknown
  setMode(next: string): unknown
}

/** The Host services the channel mounts through. */
interface WebContext {
  effect(factory: () => () => void, label: string): unknown
  connection: { requestRejection(req: unknown): number | undefined }
  webServer: {
    register(route: {
      kind: 'prefix'
      path: string
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    }): () => void
  }
}

/** A JSON body parsed from the request stream, or the failure to answer with. */
async function readJsonBody(req: IncomingMessage): Promise<{ value?: unknown; tooLarge?: boolean; malformed?: boolean }> {
  const declared = Number(req.headers['content-length'] ?? '')
  if (Number.isFinite(declared) && declared > BODY_MAX) return { tooLarge: true }
  const chunks: Uint8Array[] = []
  let received = 0
  for await (const chunk of req) {
    received += chunk.byteLength
    if (received > BODY_MAX) return { tooLarge: true }
    chunks.push(chunk)
  }
  try {
    return { value: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
  } catch {
    return { malformed: true }
  }
}

/** Answer one request with a `server-response` envelope carrying an error. */
function fail(res: ServerResponse, rpcId: unknown, code: string, message: string): void {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { code, message, details: {} } } }))
}

/**
 * Mount the channel on the Host's web server.
 *
 * The services are resolved inside an injected scope because `webServer` is not
 * yet reachable when `apply` runs on every Host.
 *
 * @returns a disposer that unmounts the channel.
 */
export function mountChannel(
  ctx: { inject(names: string[], run: (webCtx: WebContext) => void): unknown },
  handlers: ChannelHandlers,
  log: ChannelLog,
): () => void {
  let dispose: unknown
  try {
    ctx.inject(['connection', 'webServer'], (webCtx) => {
      dispose = webCtx.effect(() => webCtx.webServer.register({
        kind: 'prefix',
        path: RPC_CHANNEL,
        handler: async (req: IncomingMessage, res: ServerResponse) => {
          // The same Host/Origin fence the Host's own `/api` transport applies,
          // so another origin's page cannot drive this plugin.
          try {
            const rejection = webCtx.connection.requestRejection(req)
            if (rejection !== undefined) {
              res.writeHead(rejection)
              res.end(rejection === 401 ? 'unauthorized' : 'forbidden')
              return
            }
          } catch (error) {
            log.debug('request fence failed: %s', (error as Error)?.message ?? String(error))
            res.writeHead(403)
            res.end('forbidden')
            return
          }
          if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-write-tool-switch/bad-request', message: 'expected POST' } }))
            return
          }
          const pathname = new URL(req.url ?? '/', 'http://dsh.internal').pathname
          const method = pathname.startsWith(`${RPC_CHANNEL}/`) ? pathname.slice(RPC_CHANNEL.length + 1) : ''
          if (method.length === 0) {
            res.writeHead(404)
            res.end()
            return
          }
          const body = await readJsonBody(req)
          if (body.tooLarge === true) {
            res.writeHead(413, { 'Content-Type': 'application/json', connection: 'close' })
            res.end(JSON.stringify({ ok: false, error: { code: 'dsh-write-tool-switch/too-large', message: 'body too large' } }))
            return
          }
          if (body.malformed === true) return fail(res, undefined, 'dsh-write-tool-switch/bad-request', 'body is not JSON')
          const envelope = body.value as { type?: unknown; rpcId?: unknown; method?: unknown; payload?: { args?: Record<string, unknown> } } | null
          if (envelope === null || typeof envelope !== 'object' || envelope.type !== 'client-request' || typeof envelope.rpcId !== 'string' || typeof envelope.method !== 'string') {
            return fail(res, undefined, 'dsh-write-tool-switch/bad-request', 'invalid client-request envelope')
          }
          if (envelope.method !== method) {
            return fail(res, envelope.rpcId, 'dsh-write-tool-switch/bad-request', `method ${envelope.method} does not match endpoint ${method}`)
          }
          let value: unknown
          try {
            value = dispatch(handlers, method, envelope.payload?.args ?? {})
          } catch (error) {
            return fail(res, envelope.rpcId, 'dsh-write-tool-switch/failed', (error as Error)?.message ?? String(error))
          }
          if (value === undefined) {
            return fail(res, envelope.rpcId, 'dsh-write-tool-switch/unknown-method', `unknown method ${method}`)
          }
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ type: 'server-response', rpcId: envelope.rpcId, result: { ok: true, value } }))
        },
      }), 'dsh-dsh-write-tool-switch: channel')
      log.debug('channel mounted at %s', RPC_CHANNEL)
    })
  } catch (error) {
    log.write('could not mount the settings channel: %s', (error as Error)?.message ?? String(error))
    return () => {}
  }
  return () => {
    try {
      if (typeof dispose === 'function') (dispose as () => void)()
    } catch {
      // Already unmounted (the plugin is being disposed).
    }
  }
}

/** Route one method name to its handler; `undefined` means "no such method". */
export function dispatch(handlers: ChannelHandlers, method: string, args: Record<string, unknown>): unknown {
  switch (method) {
    case 'describe':
    case 'getMode':
      return handlers.getMode()
    case 'setMode':
      return handlers.setMode(String(args.mode ?? args.next ?? ''))
    default:
      return undefined
  }
}
