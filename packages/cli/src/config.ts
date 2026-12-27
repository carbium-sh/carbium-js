import { randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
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
/** A version 1 file with an object of profiles, else undefined. An entry in it that is no profile, no list of keys or no key is left out here and named in `odd`: the rest can be read, and only a save would lose it. */
function credentials(v: unknown): { data: Credentials; odd: string | undefined } | undefined {
  if (!isMap(v) || v['version'] !== 1 || !isMap(v['profiles'])) return undefined
  const profiles: Record<string, Profile> = own({})
  let odd: string | undefined
  for (const [name, p] of Object.entries(v['profiles'])) {
    if (!isMap(p)) {
      odd ??= `profile ${name}`
      continue
    }
    const keys = p['serviceKeys'] ?? {}
    const bad = isMap(keys) ? Object.keys(keys).find((k) => !isMap(keys[k])) : ''
    if (bad !== undefined) odd ??= `${bad ? `service key ${bad}` : 'serviceKeys'} of profile ${name}`
    profiles[name] = bad === undefined ? p : own({ ...p, serviceKeys: own(Object.fromEntries(Object.entries(Object(keys) as Record<string, unknown>).filter(([, k]) => isMap(k)))) as Record<string, StoredServiceKey> })
  }
  return { data: { ...v, version: 1, profile: typeof v['profile'] === 'string' ? v['profile'] : 'default', profiles }, odd }
}

const pause = (): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 + Math.random() * 10)
const tempName = (file: string): string => `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
const codeOf = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code
/** After something is done, or beside the error that counts: a file that cannot be removed now is removed by a later save. */
const removeQuietly = (path: string): void => {
  try {
    rmSync(path, { force: true })
  } catch {
    // left for a later save
  }
}

interface Lock {
  /** Still this command's own: another one may have taken a lock that did not change for five seconds. */
  mine(): boolean
  release(): void
}
/**
 * One carbium command at a time between reading the credentials file and replacing it, a few milliseconds: without this, two
 * that save at the same moment still lose one key. Each lock holds a token of its own. One that stays the same for five
 * seconds was left by a command that was killed or stopped, and is taken away; a holder that goes on after that sees that the
 * lock is no longer its own. All times are of the monotonic clock, which nobody sets.
 */
function takeLock(file: string, until: number): Lock {
  const path = `${file}.lock`
  const token = `${process.pid} ${randomBytes(12).toString('hex')}\n`
  const read = (p: string): { token: string; id: string } | undefined => {
    try {
      const { ino, mtimeMs } = lstatSync(p)
      const text = readFileSync(p, 'utf8')
      return { token: text, id: `${ino} ${mtimeMs} ${text}` }
    } catch {
      return undefined // gone, or not to be read just now
    }
  }
  const mine = (): boolean => read(path)?.token === token
  let seen: string | undefined
  let since = performance.now()
  for (;;) {
    let refused: unknown
    try {
      const fd = openSync(path, 'wx', 0o600)
      try {
        writeFileSync(fd, token)
      } catch (e) {
        removeQuietly(path)
        throw e
      } finally {
        closeSync(fd)
      }
      return { mine, release: () => void (mine() && removeQuietly(path)) }
    } catch (e) {
      if (codeOf(e) !== 'EEXIST' && !(codeOf(e) === 'EPERM' && platform() === 'win32')) throw e // Windows says EPERM for a file being removed
      refused = e
    }
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${path} is a folder where carbium puts its lock; remove it`)
    const now = performance.now()
    const id = read(path)?.id
    if (id !== seen) [seen, since] = [id, now]
    else if (now - since > 5000) {
      if (id !== undefined) takeAway(id)
      else if (codeOf(refused) === 'EPERM') throw refused // no lock to see for five seconds: the folder itself refuses
    }
    if (now > until) throw new Error(`${path} has been in the way for a minute, so nothing was saved; remove it when no other carbium command runs`)
    pause()
  }
  /** Renames the stale lock to a name of this command's own first, so that what is removed is the one that was judged. */
  function takeAway(judged: string): void {
    const aside = tempName(file)
    try {
      renameSync(path, aside)
    } catch {
      return // another command was faster, or it cannot be moved: the wait goes on
    }
    if (read(aside)?.id !== judged) {
      try {
        linkSync(aside, path) // a live one, made in between: put back, unless there is a new one already
      } catch {
        // its holder sees that it is gone, and starts again
      }
    }
    removeQuietly(aside)
    seen = undefined
  }
}

/** The credentials file: 0600 in a 0700 directory, written atomically; keys as plain text, as the docs' own script does. */
export class Store {
  readonly dir: string
  readonly file: string
  /** Why the file that is there cannot be read, or in part only; it is never overwritten then. */
  problem: { why: string; error: Error; rest?: boolean } | undefined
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
    let rest = false
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'), (_k, v: unknown) => (isMap(v) ? own(v) : v))
      const found = credentials(parsed)
      if (found) {
        this.#data = found.data
        if (found.odd === undefined) return
        rest = true
      }
      why = found ? `has an entry that cannot be read (${found.odd})` : 'is not a version 1 credentials file'
    } catch (e) {
      const { code, message } = e as NodeJS.ErrnoException
      if (code) why = `cannot be read (${message})`
      if (code === 'EISDIR') {
        this.problem = { why, error: e as Error } // a folder in its place: nothing there to overwrite, and no save can
        return
      }
    }
    this.problem = { why, rest, error: new CliError(EXIT.usage, `${this.file} ${why}, so it is not overwritten`, 'what to do: repair it, or move it away, then run the command again') }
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
    const until = performance.now() + 60_000
    for (let tries = 0; tries < 5; tries++) {
      const held = takeLock(file, until)
      try {
        this.#sweep(file) // before the read: a holder that was stopped and goes on finds its temporary file gone, and replaces nothing
        if (this.#write(file, text(), held)) return
      } finally {
        held.release()
      }
    }
    throw new Error(`other carbium commands took ${file}.lock away five times, so nothing was saved; run the command again`)
  }
  /** False when the lock was taken away meanwhile: nothing is replaced then, and the caller reads the file again. */
  #write(file: string, text: string | Buffer | undefined, held: Lock): boolean {
    const tmp = tempName(file)
    let made = false
    try {
      const fd = openSync(tmp, 'wx', 0o600)
      made = true
      try {
        writeFileSync(fd, text ?? '')
      } finally {
        closeSync(fd)
      }
      for (const start = performance.now(); ; pause()) {
        if (!held.mine()) return false
        if (text === undefined) return true
        try {
          renameSync(tmp, file)
          made = false
          return true
        } catch (e) {
          if (!held.mine()) return false
          // Windows refuses for a moment while another program has the file open
          if (platform() !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(codeOf(e) ?? '') || performance.now() - start > 2000) throw e
        }
      }
    } finally {
      if (made) removeQuietly(tmp) // the temp file this call made, never another
    }
  }
  /** Removes the temporary files of commands that were killed: they hold every key, and only the holder of the lock makes one. */
  #sweep(file: string): void {
    try {
      const start = `${basename(file)}.`
      for (const d of readdirSync(dirname(file), { withFileTypes: true })) if (d.isFile() && d.name.startsWith(start) && /^\d+\.[0-9a-f]{12}\.tmp$/.test(d.name.slice(start.length))) removeQuietly(join(dirname(file), d.name))
    } catch {
      // a folder that cannot be listed: they stay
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

