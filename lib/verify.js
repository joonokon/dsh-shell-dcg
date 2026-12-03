/**
 * "Is this dcg the binary that release published?"
 *
 * Upstream signs nothing, and its `SHA256SUMS` covers the archives only, so the
 * executable's own digest has to be learned once (`tools/checksums.mjs`) and
 * kept in `data/checksums.json`. This module answers from that table when it has
 * an entry, and otherwise downloads the release asset once, unpacks it, and
 * records what it found — so the second question costs nothing.
 *
 * What this proves and what it does not: it catches a binary that was replaced
 * after installation, a corrupted download, or a version that never matched the
 * release it claims. It cannot catch an attacker who can rewrite both the binary
 * and this plugin's cache (same user), and it cannot catch a compromised
 * upstream account, because there is no signature to check. It is a tripwire,
 * not a trust anchor.
 *
 * @module dsh-shell-dcg/lib/verify
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { dataDir } from './config.js'
import { digestOf, downloadArchive, releaseUrl, unpack } from './install.js'

const SHIPPED_TABLE = new URL('../data/checksums.json', import.meta.url)
const REPO_API = 'https://api.github.com/repos/Dicklesworthstone/destructive_command_guard'
const DOWNLOAD_TIMEOUT_MS = 300_000

/** Release asset name → the `platform-arch` key this plugin looks up. */
const TARGET_RULES = [
  [/x86_64-pc-windows-msvc/, 'win32-x64'],
  [/aarch64-pc-windows-msvc/, 'win32-arm64'],
  [/x86_64-unknown-linux/, 'linux-x64'],
  [/aarch64-unknown-linux/, 'linux-arm64'],
  [/x86_64-apple-darwin/, 'darwin-x64'],
  [/aarch64-apple-darwin/, 'darwin-arm64'],
]

/** Empty table shape; a missing file means "nothing learned yet". */
const EMPTY = Object.freeze({ schema: 1, digests: {} })

/** `platform-arch`, the same key `lib/install.js` uses for release assets. */
export function platformKey(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`
}

/** The `platform-arch` an asset name belongs to, or undefined when it is not one. */
export function targetOf(asset) {
  for (const [pattern, key] of TARGET_RULES) if (pattern.test(asset)) return key
  return undefined
}

/** Where the learned digests live: this user's data directory, not the package. */
export function cachePath(env = process.env) {
  return path.join(dataDir(env), 'checksums.json')
}

/**
 * Read one digest table.
 * @param source - a file path, a `URL`, or undefined for "empty".
 * @returns the parsed table, or the empty one when the file is absent or unusable.
 */
export function readTable(source) {
  if (source === undefined) return EMPTY
  try {
    const parsed = JSON.parse(fs.readFileSync(source, 'utf8'))
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      parsed.digests !== null &&
      typeof parsed.digests === 'object'
    ) {
      return parsed
    }
  } catch {
    // An unreadable table is an empty one; the caller falls back to a download.
  }
  return EMPTY
}

/** The table shipped with the package. */
export function shippedTable() {
  return readTable(SHIPPED_TABLE)
}

/**
 * The recorded entry for one version and platform.
 * The learned cache wins: it is what a previous verification actually saw.
 * @returns `{ entry, source }`, or undefined when neither table knows.
 */
export function lookup({ version, key, env = process.env }) {
  const cached = readTable(cachePath(env)).digests?.[version]?.[key]
  if (cached !== undefined) return { entry: cached, source: 'cache' }
  const shipped = shippedTable().digests?.[version]?.[key]
  if (shipped !== undefined) return { entry: shipped, source: 'table' }
  return undefined
}

/** Hex SHA-256 of one file, read in chunks so a 30 MiB binary is not buffered twice. */
export function binaryDigest(file) {
  const hash = createHash('sha256')
  const descriptor = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(1024 * 1024)
    let read
    while ((read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read))
    }
  } finally {
    fs.closeSync(descriptor)
  }
  return hash.digest('hex')
}

/** Merge one learned entry into the cache, 0600, atomically. */
export function remember({ version, key, entry, env = process.env }) {
  const file = cachePath(env)
  const table = readTable(file)
  const digests = { ...(table.digests ?? {}) }
  digests[version] = { ...(digests[version] ?? {}), [key]: entry }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temporary = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temporary, `${JSON.stringify({ schema: 1, digests }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    })
    fs.renameSync(temporary, file)
  } catch {
    // A cache that cannot be written only costs the next verification a download.
  }
  return entry
}

/** One GitHub API call; no token, so a busy address gets a rate-limit error. */
async function apiJson(url, fetchImpl) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-shell-dcg' },
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error(`GET ${url} → HTTP ${response.status}`)
  return response.json()
}

/**
 * Download the release asset for this platform and learn its digests.
 * @returns `{ entry }` or `{ reason }`.
 */
async function learn({ version, key, fetchImpl }) {
  let release
  try {
    release = await apiJson(`${REPO_API}/releases/tags/v${version}`, fetchImpl)
  } catch (error) {
    return { reason: `无法读取 dcg ${version} 的发布信息（${errorMessage(error)}）` }
  }
  const assets = Array.isArray(release?.assets) ? release.assets : []
  const asset = assets
    .map((entry) => String(entry.name ?? ''))
    .find((name) => targetOf(name) === key)
  if (asset === undefined) return { reason: `dcg ${version} 没有 ${key} 的发布产物` }

  const download = await downloadArchive(releaseUrl(version, asset), fetchImpl, DOWNLOAD_TIMEOUT_MS)
  if (download.ok !== true) return { reason: download.reason }
  const binary = unpack(download.data, asset, process.env)
  if (binary.ok !== true) return { reason: binary.reason }

  return {
    entry: {
      asset,
      archiveSha256: digestOf(download.data),
      binarySha256: digestOf(binary.data),
    },
  }
}

/**
 * Verify one installed binary.
 * @param options.version - the version the binary reports.
 * @param options.binaryPath - the executable to hash.
 * @param options.env - environment providing `DSH_HOME`.
 * @param options.platform - defaults to the running platform.
 * @param options.arch - defaults to the running arch.
 * @param options.fetchImpl - fetch used for the one-time download.
 * @param options.allowDownload - false answers only from the tables.
 * @returns `{ ok, version, key, source, expected, actual, asset?, reason? }`.
 */
export async function verifyBinary(options) {
  const {
    version,
    binaryPath,
    env = process.env,
    platform = process.platform,
    arch = process.arch,
    fetchImpl = globalThis.fetch,
    allowDownload = true,
  } = options

  if (typeof version !== 'string' || version.length === 0) {
    return { ok: false, source: 'none', reason: 'dcg 没有报告版本号，无法核对' }
  }
  let actual
  try {
    actual = binaryDigest(binaryPath)
  } catch (error) {
    return {
      ok: false,
      version,
      source: 'none',
      reason: `读不到 ${binaryPath}（${errorMessage(error)}）`,
    }
  }

  const key = platformKey(platform, arch)
  const found = lookup({ version, key, env })
  if (found !== undefined) {
    const ok = found.entry.binarySha256 === actual
    return {
      ok,
      version,
      key,
      source: found.source,
      asset: found.entry.asset,
      expected: found.entry.binarySha256,
      actual,
      ...(ok
        ? {}
        : { reason: `校验码不匹配：这个 dcg 不是 dcg ${version} 发布的 ${found.entry.asset}` }),
    }
  }

  if (allowDownload !== true || typeof fetchImpl !== 'function') {
    return {
      ok: false,
      version,
      key,
      source: 'none',
      actual,
      reason: `没有 dcg ${version} 的摘要记录，且当前不允许下载核对`,
    }
  }

  const learned = await learn({ version, key, fetchImpl })
  if (learned.entry === undefined)
    return { ok: false, version, key, source: 'none', actual, reason: learned.reason }

  const ok = learned.entry.binarySha256 === actual
  if (ok) remember({ version, key, entry: learned.entry, env })
  return {
    ok,
    version,
    key,
    source: 'download',
    asset: learned.entry.asset,
    expected: learned.entry.binarySha256,
    actual,
    ...(ok
      ? {}
      : { reason: `校验码不匹配：这个 dcg 不是 dcg ${version} 发布的 ${learned.entry.asset}` }),
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
