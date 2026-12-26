import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { CliError, EXIT } from './main.ts'

export interface StoredAccountKey {
  value: string
  prefix: string
  access: 'full' | 'read' | 'unknown'
  apiKeyId?: number
  expiresAt?: string | null
  madeByCli?: boolean
}
export interface StoredServiceKey {
  value: string
  prefix: string
  keyId?: number
  scope?: string[]
}
export interface Profile {
  endpoint?: string
  dashboard?: string
  dcaUrl?: string
  tokensUrl?: string
  /** The Carbon Stream host; by default the endpoint's host name on port 9443. */
  streamUrl?: string
  /** Writes are off until login --full or config set writes true. */
  writes?: boolean
  accountKey?: StoredAccountKey
  serviceKeys?: Record<string, StoredServiceKey>
  defaultServiceKey?: string
}
export interface Credentials {
  version: 1
  profile: string
  profiles: Record<string, Profile>
}

export const KEY_PREFIX_LEN = 11

/** The saved service keys of a profile, to change in place inside Store.update(). */
export const serviceKeysOf = (p: Profile): Record<string, StoredServiceKey> => (p.serviceKeys ??= own({}))
/** The name of the saved service key that calls use: the default, else the first one saved. */
export const usedServiceKey = (p: Profile): string | undefined => p.defaultServiceKey ?? Object.keys(p.serviceKeys ?? {})[0]

export function configDir(env: Record<string, string | undefined>): string {
  if (env['CARBIUM_CONFIG_DIR']) return env['CARBIUM_CONFIG_DIR']
  if (env['XDG_CONFIG_HOME']) return join(env['XDG_CONFIG_HOME'], 'carbium')
  if (platform() === 'win32' && env['APPDATA']) return join(env['APPDATA'], 'carbium')
  return join(env['HOME'] ?? homedir(), '.config', 'carbium')
}

/** An object read from the file: no name in it, not even __proto__ or constructor, is anything but its own. */
const own = <T extends object>(o: T): T => Object.assign(Object.create(null) as T, o)
const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
/** What every reader here relies on: version 1, and an object for each profile, its serviceKeys and each key. */
const isCredentials = (v: unknown): v is Credentials =>
  isMap(v) && v['version'] === 1 && isMap(v['profiles']) && Object.values(v['profiles']).every((p) => isMap(p) && ((p['serviceKeys'] ?? undefined) === undefined || (isMap(p['serviceKeys']) && Object.values(p['serviceKeys']).every(isMap))))

/**
 * One carbium command at a time between reading the credentials file and replacing it, a few milliseconds: without this, two
 * that save at the same moment still lose one key. A lock that stays the same for five seconds was left by a command that was
 * killed, and is removed.
 */
function lock(path: string): () => void {
  let seen = ''
  let since = 0
  for (;;) {
    try {
      closeSync(openSync(path, 'wx', 0o600))
      return () => rmSync(path, { force: true })
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException
      if (code !== 'EEXIST' && !(code === 'EPERM' && platform() === 'win32')) throw e // Windows says EPERM for a file being removed
      const now = lstatSync(path, { throwIfNoEntry: false })
      const id = `${now?.ino} ${now?.mtimeMs}`
      if (id !== seen) [seen, since] = [id, Date.now()]
      else if (Date.now() - since > 5000) {
        if (!now) throw e
        rmSync(path, { force: true })
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.random() * 10)
  }
}

/** The credentials file: 0600 in a 0700 directory, written atomically; keys as plain text, as the docs' own script does. */
export class Store {
  readonly dir: string
  readonly file: string
  /** Why the file that is there cannot be read; it is never overwritten then. */
  problem: { why: string; error: Error } | undefined
  #data: Credentials = { version: 1, profile: 'default', profiles: own({}) }
  /** The profile of this run. */
  #name: string | undefined

  constructor(env: Record<string, string | undefined>, warn: (line: string) => void = () => undefined) {
    this.dir = configDir(env)
    this.file = join(this.dir, 'credentials.json')
    if (platform() !== 'win32' && existsSync(this.file)) {
      const mode = statSync(this.file).mode & 0o777
      if (mode & 0o077) {
        chmodSync(this.file, 0o600)
        warn(`${this.file} was readable by others (mode ${mode.toString(8)}); set back to 600`)
      }
    }
    this.refresh()
  }

  /** Reads the file again: another carbium command may have written it since. One that cannot be read leaves the data as it was and is the problem. */
  refresh(): void {
    this.#read()
    if (this.#name !== undefined) this.profile(this.#name)
  }
  #read(): void {
    this.problem = undefined
    if (!existsSync(this.file)) {
      this.#data = { version: 1, profile: 'default', profiles: own({}) }
      return
    }
    let why = 'is not readable JSON'
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'), (_k, v: unknown) => (isMap(v) ? own(v) : v))
      if (isCredentials(parsed)) {
        this.#data = parsed
        return
      }
      why = 'is not a version 1 credentials file'
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException
      if (code) why = `cannot be read (${message})`
      if (code === 'EISDIR') {
        this.problem = { why, error: e as Error } // a folder in its place: nothing there to overwrite, and no save can
        return
      }
    }
    this.problem = { why, error: new CliError(EXIT.usage, `${this.file} ${why}, so it is not overwritten`, 'what to do: repair it, or move it away, then run the command again') }
  }

  /** The one way to save: reads the file again, applies this command's change to what it holds now, and replaces it. */
  update(change: () => void): void {
    this.#replace(() => {
      this.refresh()
      if (this.problem) throw this.problem.error
      change()
      return JSON.stringify(this.#data, null, 2) + '\n'
    })
  }
  /** Throws when the profile cannot be written now: the steps of update(), the last one too, with the bytes the file has. */
  check(): void {
    this.#replace(() => (existsSync(this.file) ? readFileSync(this.file) : undefined))
  }
  /** Writes a temporary file beside the credentials file and renames it over that; with undefined it only tries the writing. */
  #replace(text: () => string | Buffer | undefined): void {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    if (platform() !== 'win32') chmodSync(this.dir, 0o700)
    const file = this.#target()
    const unlock = lock(`${file}.lock`)
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    let made = false
    try {
      const now = text()
      const fd = openSync(tmp, 'wx', 0o600)
      made = true
      try {
        writeFileSync(fd, now ?? '')
      } finally {
        closeSync(fd)
      }
      if (now === undefined) rmSync(tmp)
      else renameSync(tmp, file)
    } catch (e) {
      if (made) rmSync(tmp, { force: true }) // the temp file this call made, never another
      throw e
    } finally {
      unlock()
    }
  }
  /** The file itself, or the one behind it when credentials.json is a link: the link stays, also one to a file not made yet. */
  #target(): string {
    let file = this.file
    for (let i = 0; lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink(); i++) {
      if (i === 40) throw new Error(`${this.file} is a link that leads nowhere`)
      file = resolve(realpathSync(dirname(file)), readlinkSync(file))
    }
    return file
  }

  get profileName(): string {
    return this.#data.profile
  }
  set profileName(name: string) {
    this.#data.profile = name
  }
  get profileNames(): string[] {
    return Object.keys(this.#data.profiles)
  }
  /** Names the profile of this run: --profile, or the stored default. */
  use(name: string): string {
    this.#name = name || this.#data.profile
    this.profile(this.#name)
    return this.#name
  }
  profile(name: string): Profile {
    return (this.#data.profiles[name] ??= {})
  }
  deleteProfile(name: string): void {
    delete this.#data.profiles[name]
  }
  /** Every secret value held, for the output redactor. */
  secrets(): string[] {
    const out: string[] = []
    for (const p of Object.values(this.#data.profiles)) {
      if (p.accountKey) out.push(p.accountKey.value)
      for (const k of Object.values(p.serviceKeys ?? {})) out.push(k.value)
    }
    return out
  }
}

/** A new 0600 file for a secret, made before the call that returns the secret: write() fills it, discard() removes it again. */
export function reserveSecretFile(path: string): { write(value: string): void; discard(): void } {
  const fd = openSync(path, 'wx', 0o600)
  const made = fstatSync(fd)
  let open = true
  const close = (): void => {
    if (open) closeSync(fd)
    open = false
  }
  return {
    write: (value) => {
      try {
        writeFileSync(fd, value + '\n')
      } finally {
        close()
      }
    },
    discard: () => {
      close()
      const now = lstatSync(path, { throwIfNoEntry: false })
      // only the empty file this run made, never one put in its place since
      if (now?.isFile() && now.ino === made.ino && now.dev === made.dev && now.size === 0) unlinkSync(path)
    },
  }
}

