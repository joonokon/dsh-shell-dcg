/**
 * The Host-side HTTP surface the settings page talks to.
 *
 * A bundle cannot add a Client-callable Remote namespace (that set is fixed when
 * DSH is built), but it can mount routes on the Host web server and let the
 * browser call them, which is how the other third-party panels do it. Four
 * routes, all loopback-only: read status, list the pack catalog, run one action,
 * and write the switch or the policy.
 *
 * Every route is owner-private data — the audit log quotes commands, `/action`
 * can install a binary or wipe that log, `/config` rewrites the profile — and
 * the Host web server has no authentication of its own. A plain loopback check
 * cannot stand in for one: the guarded shell tool runs on this same machine and
 * could `curl` the switch off, which is the guard being disarmed by the thing it
 * guards. So the routes borrow the carrier's own policy through
 * `ctx.connection` (the Host/Origin fence plus the signed browser session) and
 * keep the loopback test as an extra fence, then refuse a mutation that a
 * cross-site page could have sent — see `guard`.
 *
 * @module dsh-shell-dcg/lib/http
 */

import { clearAudit } from './audit.js'
import { AUDIT_LEVELS, AUDIT_LIMITS } from './config.js'
import { installManaged } from './install.js'
import { writePolicy } from './policy.js'
import { describeBinary, summarizeAudit } from './status.js'
import { describeDoctorFailure, runDoctor } from './doctor.js'
import { resolveBinary, readVersion, runDcg } from './dcg.js'
import { verifyBinary } from './verify.js'

/** Route prefix; the settings page hard-codes the same three paths. */
export const ROUTE_PREFIX = '/api/dsh-shell-dcg'

/** Minimum gap between two one-click installs: a tens-of-megabytes download that writes a binary. */
export const INSTALL_COOLDOWN_MS = 60_000

/** Epoch ms of the last install attempt that was allowed to start. */
let lastInstallAt = 0

/**
 * How much longer the caller must wait before another install may start.
 * A clock that moved backwards counts as "expired" rather than as a long wait,
 * so a wall-clock correction cannot lock the button for good.
 * @param lastAt - epoch ms of the previous attempt, or 0 for none.
 * @param now - epoch ms of this attempt.
 * @param windowMs - the cooldown window.
 * @returns remaining wait in ms, or 0 when the attempt may proceed.
 */
export function cooldownRemaining(lastAt, now, windowMs = INSTALL_COOLDOWN_MS) {
  if (!Number.isFinite(lastAt) || lastAt <= 0) return 0
  const elapsed = now - lastAt
  if (elapsed < 0 || elapsed >= windowMs) return 0
  return windowMs - elapsed
}

/**
 * Mount every route on a context that has `webServer`.
 * @param ctx - a context with `webServer` and `logger`.
 * @param settings - normalized plugin settings.
 * @returns the disposer that unmounts them.
 */
export function registerRoutes(ctx, settings, gate = {}) {
  const disposers = [
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/status`,
      handler: (req, res) => guard(ctx, req, res, () => status(req, res, settings, gate)),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/action`,
      handler: (req, res) =>
        guard(ctx, req, res, () => action(req, res, settings), { mutation: true }),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/config`,
      handler: (req, res) =>
        guard(ctx, req, res, () => config(ctx, req, res, settings), { mutation: true }),
    }),
    ctx.webServer.register({
      kind: 'exact',
      path: `${ROUTE_PREFIX}/packs`,
      handler: (req, res) => guard(ctx, req, res, () => packs(res, settings)),
    }),
  ]
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        // A route already unmounted by a reload is not an error worth surfacing.
      }
    }
  }
}

/**
 * Every route is personal-account data and every route can change the guard, so
 * a request has to prove it comes from the settings page on this machine.
 *
 * Three fences, cheapest first:
 *
 *   1. loopback — this page is only ever opened on the machine running the Host;
 *   2. `ctx.connection` — the carrier's Host/Origin checks and its signed browser
 *      session, which a local process that merely speaks HTTP does not have;
 *   3. `application/json` on mutations — the one content type a cross-site page
 *      cannot send without the preflight this server never answers.
 *
 * The Host header and Origin checks stay here as well, because fence 2 is absent
 * in a build without the connection service and the loopback test alone cannot
 * tell a rebinding page from the real one.
 */
function guard(ctx, req, res, run, options = {}) {
  if (!isLoopback(req)) {
    writeJson(res, 403, { ok: false, error: 'forbidden: loopback-only' })
    return
  }
  const rejection = sessionRejection(ctx, req)
  if (rejection !== undefined) {
    writeJson(res, rejection, {
      ok: false,
      error:
        rejection === 401
          ? 'unauthorized: this route needs the settings page session'
          : rejection === 503
            ? 'unavailable: this Host has no admission seam (ctx.connection); upgrade DSH'
            : "forbidden: not this machine's settings page",
    })
    return
  }
  if (!isLoopbackHost(req?.headers?.host)) {
    writeJson(res, 403, { ok: false, error: 'forbidden: unexpected host' })
    return
  }
  const origin = req?.headers?.origin
  if (origin !== undefined && !isLoopbackOrigin(origin)) {
    writeJson(res, 403, { ok: false, error: 'forbidden: unexpected origin' })
    return
  }
  if (options.mutation === true && !isJsonRequest(req)) {
    writeJson(res, 415, { ok: false, error: 'unsupported media type: application/json required' })
    return
  }
  Promise.resolve()
    .then(run)
    .catch((error) => writeJson(res, 500, { ok: false, error: errorMessage(error) }))
}

/**
 * The carrier's answer for one request: a status when it must be refused, or
 * `undefined` when it may proceed.
 *
 * A missing connection service is a refusal, not a downgrade: the route table
 * includes `/config` and `/action`, so a Host without the admission seam would
 * otherwise serve "turn the guard off" to anything on this machine. A seam that
 * throws is treated the same way — refusing the owner is recoverable, serving
 * the switch to someone else is not.
 */
function sessionRejection(ctx, req) {
  const connection = typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  if (connection === undefined) return 503
  try {
    const fence =
      typeof connection.requestRejection === 'function'
        ? connection.requestRejection(req)
        : undefined
    if (fence !== undefined) return fence
    const admission = typeof connection.admit === 'function' ? connection.admit(req) : undefined
    return admission?.rejection
  } catch (error) {
    ctx.logger?.warn?.(
      `dsh-shell-dcg: the connection service refused to answer (${errorMessage(error)}); treating the request as unauthenticated`,
    )
    return 401
  }
}

function isLoopback(req) {
  const address = req?.socket?.remoteAddress ?? ''
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

/** Names a Host header or an Origin may carry when the caller is this machine. */
const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** A Host header's hostname, or `undefined` when it is not an authority at all. */
function hostNameOf(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  try {
    // The header carries no scheme; URL only parses an authority with one.
    return new URL(`http://${value}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
}

/** `Host` names this machine. A rebinding page reaches us under its own name. */
function isLoopbackHost(value) {
  const name = hostNameOf(value)
  return name !== undefined && LOOPBACK_NAMES.has(name)
}

/** A browser that did send `Origin` must say it is this machine's own page. */
function isLoopbackOrigin(value) {
  if (typeof value !== 'string') return false
  try {
    const origin = new URL(value)
    const scheme = origin.protocol === 'http:' || origin.protocol === 'https:'
    return scheme && LOOPBACK_NAMES.has(origin.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * `application/json` with or without parameters. Anything else — notably
 * `text/plain`, the one type a cross-site page may send without a preflight —
 * means the caller is not the settings page.
 */
function isJsonRequest(req) {
  const type = req?.headers?.['content-type']
  if (typeof type !== 'string') return false
  return type.toLowerCase().split(';')[0].trim() === 'application/json'
}

/**
 * `limit` and `decisions` come from the query string so the page can preview a
 * different slice without writing config; both are whitelisted, and an absent
 * one falls back to the stored setting.
 */
async function status(req, res, settings, gate = {}) {
  const params = queryOf(req)
  const limit = limitParam(params.get('limit'), settings.audit.limit)
  const decisions = decisionsParam(params.get('decisions'), settings.audit.decisions)
  const binary = await describeBinary(settings)
  const audit = summarizeAudit(settings, process.env, { limit, decisions })
  writeJson(res, 200, {
    ok: true,
    enabled: settings.enabled,
    // `enabled` is what the profile asks for; `gate.phase` is what is actually
    // installed. They differ after a switch change the loader has not applied,
    // and while a failed boot keeps every command refused.
    gate: {
      phase: typeof gate.phase === 'string' ? gate.phase : 'unknown',
      failure: gate.failure ?? null,
      version: gate.version ?? null,
    },
    dryRun: settings.dryRun,
    binary: {
      path: binary.path ?? null,
      source: binary.source ?? null,
      version: binary.version ?? null,
      ok: binary.ok,
      reason: binary.reason ?? null,
    },
    minVersion: settings.minVersion,
    crossCheckDialects: settings.crossCheckDialects,
    policy: {
      defaultMode: settings.policy.defaultMode,
      packs: settings.policy.packs,
      packModes: settings.policy.packModes,
    },
    audit: {
      enabled: settings.audit.enabled,
      // The threshold is a write-time setting, so it is reported as stored;
      // `decisions` and `limit` describe the slice this response was cut from.
      record: settings.audit.record,
      decisions,
      limit,
      files: audit.files.length,
      lines: audit.lines,
      keepCommandText: settings.audit.keepCommandText,
      retentionDays: settings.audit.retentionDays,
      retentionEntries: settings.audit.retentionEntries,
      recent: audit.recent.map((record) => ({
        ts: record.ts ?? null,
        tool: record.tool ?? null,
        decision: record.decision ?? record.event ?? null,
        ruleId: record.ruleId ?? null,
        severity: record.severity ?? null,
        ms: record.ms ?? null,
        error: record.error ?? null,
        // A command string, or — for a `script_path` call — the path with the
        // digest of the file's text, which the log never keeps in full.
        command: record.command ?? null,
        script: record.script ?? null,
        commandHash: record.commandHash ?? null,
        commandLength: record.commandLength ?? null,
      })),
    },
  })
}

function queryOf(req) {
  try {
    return new URL(req?.url ?? '', 'http://127.0.0.1').searchParams
  } catch {
    return new URLSearchParams()
  }
}

/** `?limit=` — anything not on the menu keeps the stored value. */
function limitParam(raw, fallback) {
  const value = Number.parseInt(raw ?? '', 10)
  return AUDIT_LIMITS.includes(value) ? value : fallback
}

/**
 * `?decisions=warn,deny` — empty means "show nothing", and a value made only of
 * words this plugin does not know falls back to the stored setting rather than
 * silently blanking the page.
 */
function decisionsParam(raw, fallback) {
  if (typeof raw !== 'string') return fallback
  if (raw.trim().length === 0) return []
  const chosen = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => AUDIT_LEVELS.includes(entry))
  return chosen.length === 0 ? fallback : [...new Set(chosen)]
}

async function action(req, res, settings) {
  const body = await readJson(req)
  if (body === TOO_LARGE) {
    writeJson(res, 413, { ok: false, error: `request body over ${MAX_BODY_BYTES} bytes` })
    return
  }
  const kind = typeof body?.action === 'string' ? body.action : ''
  if (kind === 'doctor') {
    const binary = resolveBinary(settings)
    if (binary.path === undefined) {
      writeJson(res, 200, { ok: false, error: 'dcg 未找到；先安装或设置 dcgPath' })
      return
    }
    const policyFile = writePolicy(settings).path
    const result = await runDoctor({ settings, binary, policyFile, cwd: process.cwd() })
    writeJson(res, 200, {
      ok: result.ok,
      version: result.version ?? null,
      checks: result.checks,
      error: result.ok ? null : describeDoctorFailure(result),
    })
    return
  }
  if (kind === 'verify-binary') {
    const binary = resolveBinary(settings)
    if (binary.path === undefined) {
      writeJson(res, 200, { ok: false, error: 'dcg 未找到；先安装或设置 dcgPath' })
      return
    }
    const probed = await readVersion(binary.path)
    if (probed.version === undefined) {
      writeJson(res, 200, { ok: false, error: probed.reason ?? 'dcg 没有报告版本号' })
      return
    }
    // Verifying means hashing what is on disk and comparing it with what the
    // matching release published; only a table miss costs a download.
    const result = await verifyBinary({ version: probed.version, binaryPath: binary.path })
    writeJson(res, 200, {
      ok: result.ok === true,
      version: probed.version,
      path: binary.path,
      source: result.source ?? null,
      expected: result.expected ?? null,
      actual: result.actual ?? null,
      error: result.ok === true ? null : (result.reason ?? '校验码不匹配'),
    })
    return
  }
  if (kind === 'install') {
    const wait = cooldownRemaining(lastInstallAt, Date.now())
    if (wait > 0) {
      writeJson(res, 429, {
        ok: false,
        error: `install already ran; retry in ${Math.ceil(wait / 1000)}s`,
      })
      return
    }
    // Stamp before awaiting: two concurrent requests must not both start a download.
    lastInstallAt = Date.now()
    const result = await installManaged()
    writeJson(
      res,
      200,
      result.ok
        ? { ok: true, version: result.version, path: result.path }
        : { ok: false, error: result.reason },
    )
    return
  }
  if (kind === 'clear-audit') {
    const cleared = clearAudit()
    writeJson(res, 200, { ok: true, files: cleared.files, removed: cleared.removed })
    return
  }
  writeJson(res, 400, { ok: false, error: `unknown action "${kind}"` })
}

/**
 * The pack catalog, so the settings page can offer real ids instead of a free
 * text field. `dcg packs` ignores `--config`, so the enabled flags here are the
 * machine's own; what matters to the page is which ids this plugin selects.
 */
async function packs(res, settings) {
  const binary = resolveBinary(settings)
  if (binary.path === undefined) {
    writeJson(res, 200, {
      ok: false,
      error: 'dcg 未找到',
      configured: settings.policy.packs,
      packs: [],
    })
    return
  }
  const result = await runDcg(binary.path, ['packs', '--format', 'json'], {
    timeoutMs: settings.timeoutMs,
  })
  if (result.failure !== undefined) {
    writeJson(res, 200, {
      ok: false,
      error: result.failure,
      configured: settings.policy.packs,
      packs: [],
    })
    return
  }

  let parsed
  try {
    parsed = JSON.parse(result.stdout)
  } catch {
    writeJson(res, 200, {
      ok: false,
      error: 'cannot parse `dcg packs --format json`',
      configured: settings.policy.packs,
      packs: [],
    })
    return
  }

  const configured = settings.policy.packs
  const selects = (id) => configured.some((entry) => entry === id || id.startsWith(`${entry}.`))
  const list = (Array.isArray(parsed.packs) ? parsed.packs : []).map((pack) => ({
    id: pack.id,
    name: pack.name ?? pack.id,
    category: pack.category ?? '',
    selected: selects(pack.id),
    // `dcg packs` has no --config, so this is the machine's own answer, carried
    // only as a hint and never as the plugin's setting.
    enabledOnMachine: pack.enabled === true,
  }))

  writeJson(res, 200, { ok: true, configured, packs: list })
}

async function config(ctx, req, res, settings) {
  const body = await readJson(req)
  if (body === TOO_LARGE) {
    writeJson(res, 413, { ok: false, error: `request body over ${MAX_BODY_BYTES} bytes` })
    return
  }
  const hasEnabled = typeof body?.enabled === 'boolean'
  const policy = pickPolicy(body?.policy)
  const hasPolicy = policy !== undefined
  const audit = pickAudit(body?.audit)
  const hasAudit = audit !== undefined
  const hasCrossCheck = body?.crossCheckDialects !== undefined
  if (
    hasCrossCheck &&
    body.crossCheckDialects !== 'on-allow' &&
    body.crossCheckDialects !== 'never'
  ) {
    writeJson(res, 400, { ok: false, error: 'crossCheckDialects must be "on-allow" or "never"' })
    return
  }
  if (!hasEnabled && !hasPolicy && !hasAudit && !hasCrossCheck) {
    writeJson(res, 400, { ok: false, error: 'send enabled, policy, or audit' })
    return
  }

  const entry = ctx.fiber?.entry
  const editor = ctx.get?.('configEditor')
  if (entry === undefined || editor === undefined) {
    writeJson(res, 409, { ok: false, error: '这个 profile 不支持保存配置；请改 cordis.patch.yml' })
    return
  }
  try {
    await editor.edit(entry, (current) => ({
      ...current,
      ...(hasEnabled ? { enabled: body.enabled } : {}),
      ...(hasPolicy ? { policy: { ...(current.policy ?? {}), ...policy } } : {}),
      ...(hasAudit ? { audit: { ...(current.audit ?? {}), ...audit } } : {}),
      ...(hasCrossCheck ? { crossCheckDialects: body.crossCheckDialects } : {}),
    }))
  } catch (error) {
    writeJson(res, 409, { ok: false, error: errorMessage(error) })
    return
  }
  writeJson(res, 200, {
    ok: true,
    enabled: hasEnabled ? body.enabled : settings.enabled,
    policy: hasPolicy ? { ...settings.policy, ...policy } : settings.policy,
    audit: hasAudit ? { ...settings.audit, ...audit } : settings.audit,
    crossCheckDialects: hasCrossCheck ? body.crossCheckDialects : settings.crossCheckDialects,
  })
}

/** Only the audit keys this plugin understands, and only in the right shapes. */
function pickAudit(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const picked = {}
  for (const key of ['enabled', 'keepCommandText']) {
    if (typeof raw[key] === 'boolean') picked[key] = raw[key]
  }
  for (const key of ['retentionDays', 'retentionEntries', 'commandMaxChars']) {
    if (Number.isInteger(raw[key])) picked[key] = raw[key]
  }
  // Reject what the loader would only warn about later: this writes the profile,
  // and a value the plugin then ignores is worse than a refused request.
  if (typeof raw.record === 'string') {
    if (!AUDIT_LEVELS.includes(raw.record)) return undefined
    picked.record = raw.record
  }
  if (raw.decisions !== undefined) {
    if (
      !Array.isArray(raw.decisions) ||
      raw.decisions.some((level) => !AUDIT_LEVELS.includes(level))
    )
      return undefined
    picked.decisions = AUDIT_LEVELS.filter((level) => raw.decisions.includes(level))
  }
  if (raw.limit !== undefined) {
    if (!AUDIT_LIMITS.includes(raw.limit)) return undefined
    picked.limit = raw.limit
  }
  return Object.keys(picked).length > 0 ? picked : undefined
}

/** Only the policy keys this plugin understands, and only in the right shapes. */
function pickPolicy(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const picked = {}
  if (Array.isArray(raw.packs) && raw.packs.every((entry) => typeof entry === 'string')) {
    picked.packs = raw.packs
  }
  for (const key of ['defaultMode', 'observeUntil']) {
    if (typeof raw[key] === 'string') picked[key] = raw[key]
  }
  if (
    raw.packModes !== null &&
    typeof raw.packModes === 'object' &&
    !Array.isArray(raw.packModes)
  ) {
    picked.packModes = raw.packModes
  }
  return Object.keys(picked).length > 0 ? picked : undefined
}

/** Cap on a request body; the bodies here are one boolean or one action name. */
export const MAX_BODY_BYTES = 64 * 1024

/** Marker for "the client sent more than {@link MAX_BODY_BYTES}". */
const TOO_LARGE = Symbol('body-too-large')

/**
 * Read one JSON body.
 *
 * An oversized body is answered 413 instead of destroying the request: the
 * earlier version called `req.destroy()` and awaited a Promise that `end` and
 * `error` both never settled, so the handler hung for the life of the process.
 * Buffering stops at the cap and the rest of the body is discarded.
 *
 * @returns the parsed body, `undefined` when it is not JSON, or `TOO_LARGE`.
 */
function readJson(req) {
  return new Promise((resolve) => {
    let text = ''
    let done = false
    const finish = (value) => {
      if (done) return
      done = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      if (done) return
      text += chunk
      if (text.length > MAX_BODY_BYTES) {
        text = ''
        finish(TOO_LARGE)
      }
    })
    req.on('end', () => {
      try {
        finish(JSON.parse(text.length === 0 ? '{}' : text))
      } catch {
        finish(undefined)
      }
    })
    req.on('error', () => finish(undefined))
  })
}

function writeJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
