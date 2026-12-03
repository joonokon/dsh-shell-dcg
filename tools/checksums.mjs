/**
 * Record what upstream published, per release and per platform.
 *
 * `data/checksums.json` answers one question without a network round trip: is the
 * `dcg` on this machine the binary that release shipped? Upstream publishes a
 * `SHA256SUMS` for its archives only, so the executable's own digest has to be
 * read out of the archive once — which is what this tool does, and why it is a
 * build step rather than something a settings page waits for.
 *
 * Usage:
 *   node tools/checksums.mjs                 # every stable release at or above minVersion the table lacks
 *   node tools/checksums.mjs 0.17.2 0.18.0   # only these versions
 *
 * Environment:
 *   GH_TOKEN  optional; without it the GitHub API is rate-limited per address.
 *
 * @module tools/checksums
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { DEFAULTS, compareVersions } from '../lib/config.js'
import { digestOf, downloadArchive, releaseUrl, unpack } from '../lib/install.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const tableFile = path.join(root, 'data', 'checksums.json')

const REPO = 'Dicklesworthstone/destructive_command_guard'
const API = `https://api.github.com/repos/${REPO}/releases`
const DOWNLOAD_TIMEOUT_MS = 300_000

/**
 * Release asset names carry the target triple; this is the one place that turns
 * a name into the `platform-arch` key the plugin looks up.
 */
const TARGET_RULES = [
  [/x86_64-pc-windows-msvc/, 'win32-x64'],
  [/aarch64-pc-windows-msvc/, 'win32-arm64'],
  [/x86_64-unknown-linux/, 'linux-x64'],
  [/aarch64-unknown-linux/, 'linux-arm64'],
  [/x86_64-apple-darwin/, 'darwin-x64'],
  [/aarch64-apple-darwin/, 'darwin-arm64'],
]

/** `platform-arch` for one asset name, or undefined when it is not a binary we recognise. */
export function targetOf(asset) {
  for (const [pattern, key] of TARGET_RULES) if (pattern.test(asset)) return key
  return undefined
}

function readTable() {
  try {
    const parsed = JSON.parse(fs.readFileSync(tableFile, 'utf8'))
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      parsed.digests !== null &&
      typeof parsed.digests === 'object'
    )
      return parsed
  } catch {
    // A missing or unreadable table is simply an empty one.
  }
  return { schema: 1, digests: {} }
}

function writeTable(table) {
  const versions = Object.keys(table.digests).sort((left, right) => compareVersions(left, right))
  const ordered = { schema: 1, digests: {} }
  for (const version of versions) {
    const platforms = table.digests[version]
    ordered.digests[version] = {}
    for (const key of Object.keys(platforms).sort()) ordered.digests[version][key] = platforms[key]
  }
  fs.writeFileSync(tableFile, `${JSON.stringify(ordered, null, 2)}\n`, 'utf8')
}

/** One GitHub API call, with the token when the environment carries one. */
async function apiJson(url) {
  const headers = { accept: 'application/vnd.github+json', 'user-agent': 'dsh-shell-dcg' }
  if (typeof process.env.GH_TOKEN === 'string' && process.env.GH_TOKEN.length > 0) {
    headers.authorization = `Bearer ${process.env.GH_TOKEN}`
  }
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`GET ${url} → HTTP ${response.status}`)
  return response.json()
}

/** Every stable release tag at or above `minVersion`, newest first. */
async function listVersions(minVersion) {
  const releases = await apiJson(`${API}?per_page=100`)
  return releases
    .map((release) => String(release.tag_name ?? '').replace(/^v/, ''))
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
    .filter((version) => compareVersions(version, minVersion) >= 0)
}

/** Record one version; returns how many platform entries were added. */
async function record(version, table) {
  const assets = await apiJson(`${API}/tags/v${version}`)
  const wanted = (Array.isArray(assets.assets) ? assets.assets : [])
    .map((asset) => ({ name: String(asset.name ?? ''), key: targetOf(String(asset.name ?? '')) }))
    .filter((asset) => asset.key !== undefined)

  const existing = table.digests[version] ?? {}
  let added = 0
  for (const asset of wanted) {
    if (existing[asset.key] !== undefined) continue
    const download = await downloadArchive(
      releaseUrl(version, asset.name),
      globalThis.fetch,
      DOWNLOAD_TIMEOUT_MS,
    )
    if (download.ok !== true) {
      console.warn(`  ${version} ${asset.name}: ${download.reason}`)
      continue
    }
    const binary = unpack(download.data, asset.name, process.env)
    if (binary.ok !== true) {
      console.warn(`  ${version} ${asset.name}: ${binary.reason}`)
      continue
    }
    existing[asset.key] = {
      asset: asset.name,
      archiveSha256: digestOf(download.data),
      binarySha256: digestOf(binary.data),
    }
    added += 1
    console.log(
      `  ${version} ${asset.key} ${asset.name} → ${existing[asset.key].binarySha256.slice(0, 12)}…`,
    )
  }
  if (added > 0) table.digests[version] = existing
  return added
}

async function main() {
  const requested = process.argv.slice(2).filter((argument) => !argument.startsWith('-'))
  const table = readTable()
  const versions = requested.length > 0 ? requested : await listVersions(DEFAULTS.minVersion)
  const todo = versions.filter((version) => table.digests[version] === undefined)

  if (todo.length === 0) {
    console.log(`checksums: ${versions.length} release(s) already recorded; nothing to do`)
    return
  }

  console.log(`checksums: recording ${todo.join(', ')}`)
  let added = 0
  for (const version of todo) {
    try {
      added += await record(version, table)
    } catch (error) {
      console.warn(`  ${version}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  writeTable(table)
  console.log(
    `checksums: ${added} new platform entr${added === 1 ? 'y' : 'ies'} → ${path.relative(root, tableFile)}`,
  )
}

await main()
