/// <reference lib="es2023" />

/**
 * Minimal ambient declarations for the Host-provided globals this plugin uses.
 *
 * The plugin ships only `lib/`, so it is compiled without `@types/node`; every
 * declaration here is one the Host runtime guarantees at load time.
 */

declare const Buffer: {
  alloc(size: number): Uint8Array
  byteLength(input: string, encoding?: string): number
  concat(chunks: readonly Uint8Array[]): { toString(encoding: string): string }
  from(input: string, encoding?: string): Uint8Array
}

declare const process: {
  readonly env: Record<string, string | undefined>
  readonly platform: string
}

declare class TextDecoder {
  constructor(label?: string, options?: { ignoreBOM?: boolean })
  decode(input?: Uint8Array): string
}

declare class TextEncoder {
  encode(input?: string): Uint8Array
}

declare class URL {
  constructor(input: string, base?: string)
  readonly pathname: string
}

/** The subset of a Node HTTP request/response pair the channel touches. */
declare interface IncomingMessage {
  method?: string
  url?: string
  headers: Record<string, string | string[] | undefined>
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array>
}

declare interface ServerResponse {
  writeHead(status: number, headers?: Record<string, string | number>): void
  end(payload?: string): void
}

declare module 'node:path' {
  export function basename(path: string): string
  export function dirname(path: string): string
  export function extname(path: string): string
  export function isAbsolute(path: string): boolean
  export function join(...parts: string[]): string
  export function relative(from: string, to: string): string
  export function resolve(...parts: string[]): string
  export function sep(): string
}

declare module 'node:child_process' {
  export function execFile(
    file: string,
    args: readonly string[],
    options: { windowsHide?: boolean },
    callback: (error: unknown, stdout: string, stderr: string) => void,
  ): unknown
}

declare module 'node:fs' {
  export function existsSync(path: string): boolean
  export function readFileSync(path: string, encoding?: string): string
  export function statSync(path: string): { size: number; mtimeMs: number; ino: number }
  export function readdirSync(path: string): string[]
}

declare module 'node:fs/promises' {
  export function open(path: string, flags?: string): Promise<{
    read(buffer?: Uint8Array, offset?: number, length?: number, position?: number): Promise<{ bytesRead: number; buffer: Uint8Array }>
    write(buffer: Uint8Array): Promise<{ bytesWritten: number }>
    writeFile(data: string, encoding?: string): Promise<void>
    truncate(length?: number): Promise<void>
    sync(): Promise<void>
    close(): Promise<void>
    stat(options?: { bigint?: boolean }): Promise<{
      size: number
      mtimeMs: number
      ino: number
      isFile(): boolean
      isDirectory(): boolean
    }>
  }>
  export function readFile(path: string, encoding: 'utf8'): Promise<string>
  export function stat(path: string): Promise<{ size: number; mtimeMs: number; ino: number; mode: number; isFile(): boolean; isDirectory(): boolean }>
  export function mkdir(path: string, options?: { recursive?: boolean }): Promise<unknown>
  export function utimes(path: string, atime: number, mtime: number): Promise<void>
}
