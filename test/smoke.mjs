/**
 * Smoke test: pure Node, no Harness runtime.
 *
 * Covers the parts that are easy to get wrong and cheap to check — config
 * normalization, the exact dcg argv, verdict parsing, decision mapping, policy
 * rendering, and the process layer (spawn, timeout, concurrency).
 *
 * Run: node test/smoke.mjs
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

import {
  compareVersions,
  extractCommand,
  normalizeConfig,
  policyPath,
  auditDir,
  otherDialect,
  planJudgment,
} from '../lib/config.js'
import { createAudit, levelOf, localDay } from '../lib/audit.js'
import { summarizeAudit } from '../lib/status.js'
import {
  buildTestArgs,
  cleanEnv,
  createLimiter,
  parseVerdict,
  resolveBinary,
  runDcg,
} from '../lib/dcg.js'
import { mapDecision, reasonFor, stricterVerdict } from '../lib/gate.js'
import { buildPolicyToml as policyToml } from '../lib/policy.js'
import { redactSecrets } from '../lib/redact.js'
import { binaryDigest, cachePath, platformKey, remember, verifyBinary } from '../lib/verify.js'
import { matchedLine, readScript, resolveScriptTarget, resolveWorkdir } from '../lib/script.js'
import { TARGETS, digestOf, installManaged, releaseUrl, targetFor } from '../lib/install.js'
import { extractNamed, listEntries, readEntry } from '../lib/zip.js'

const results = []
async function check(name, fn) {
  try {
    await fn()
    results.push({ name, ok: true })
    process.stdout.write(`ok   ${name}\n`)
  } catch (error) {
    results.push({ name, ok: false, error })
    process.stdout.write(
      `FAIL ${name}\n     ${error instanceof Error ? error.message : String(error)}\n`,
    )
  }
}

// ---------------------------------------------------------------- config ----

await check('defaults are complete and frozen', () => {
  const { settings, warnings } = normalizeConfig(undefined)
  assert.equal(warnings.length, 0)
  assert.equal(settings.enabled, false)
  assert.equal(settings.failClosed, true)
  assert.equal(settings.onNotReady, 'deny')
  assert.deepEqual(settings.tools, ['bash', 'pwsh', 'ops_bash', 'ssh_exec'])
  assert.equal(settings.dialects.pwsh, 'ps')
  assert.equal(settings.matchUnlistedTools, true)
  assert.equal(settings.crossCheckDialects, 'on-allow')
  assert.ok(Object.isFrozen(settings))
})

await check('bad values fall back with warnings, never throw', () => {
  const { settings, warnings } = normalizeConfig({
    enabled: 'yes',
    timeoutMs: -5,
    maxConcurrent: 1.5,
    tools: 'ops_bash',
    matchUnlistedTools: 'yes',
    crossCheckDialects: 'sometimes',
    onAsk: 'maybe',
    dialects: { pwsh: 'cmd', bash: 'posix' },
    policy: { packModes: { 'core.git': 'nope', 'core.fs': 'warn' } },
    audit: { retentionDays: 0 },
  })
  assert.equal(settings.enabled, false)
  assert.equal(settings.timeoutMs, 3000)
  assert.equal(settings.maxConcurrent, 4)
  assert.deepEqual(settings.tools, ['bash', 'pwsh', 'ops_bash', 'ssh_exec'])
  assert.equal(settings.onAsk, 'ask')
  assert.equal(settings.dialects.pwsh, 'ps')
  assert.equal(settings.dialects.bash, 'posix')
  assert.equal(settings.matchUnlistedTools, true)
  assert.equal(settings.crossCheckDialects, 'on-allow')
  assert.deepEqual(settings.policy.packModes, { 'core.fs': 'warn' })
  assert.equal(settings.audit.retentionDays, 30)
  assert.ok(warnings.length >= 6, `expected several warnings, got ${warnings.length}`)
})

await check('unlisted tools are judged by their arguments', () => {
  const { settings } = normalizeConfig(undefined)
  assert.deepEqual(planJudgment(settings, 'bash', {}), { dialect: 'posix', source: 'tool' })
  assert.deepEqual(planJudgment(settings, 'pwsh', {}), { dialect: 'ps', source: 'tool' })
  assert.deepEqual(planJudgment(settings, 'run_cmd', { command: 'ls' }), {
    dialect: 'posix',
    source: 'args',
  })
  assert.deepEqual(planJudgment(settings, 'run_cmd', { script_path: 'x.sh' }), {
    dialect: 'posix',
    source: 'args',
  })
  assert.equal(planJudgment(settings, 'run_cmd', { foo: 1 }), undefined)
  assert.equal(planJudgment(settings, 'write', { file_path: 'x' }), undefined)
})

await check('argument matching can be turned off', () => {
  const { settings } = normalizeConfig({ matchUnlistedTools: false })
  assert.equal(planJudgment(settings, 'run_cmd', { command: 'ls' }), undefined)
  assert.deepEqual(planJudgment(settings, 'bash', {}), { dialect: 'posix', source: 'tool' })
})

await check('cross-check compares verdicts and knows the other dialect', () => {
  assert.equal(otherDialect('posix'), 'ps')
  assert.equal(otherDialect('ps'), 'posix')
  const allow = { decision: 'allow' }
  assert.equal(stricterVerdict(allow, { decision: 'warn' }).decision, 'warn')
  assert.equal(stricterVerdict(allow, { decision: 'ask' }).decision, 'ask')
  assert.equal(stricterVerdict({ decision: 'deny' }, allow).decision, 'deny')
  assert.equal(stricterVerdict(allow, allow), allow)
  assert.equal(stricterVerdict(allow, { decision: 'indeterminate' }).decision, 'indeterminate')
})

await check('policy settings are parsed', () => {
  const { settings } = normalizeConfig({
    policy: {
      packs: ['core.git', ' core.filesystem ', ''],
      defaultMode: 'deny',
      observeUntil: '2026-11-30',
      packModes: { 'core.git': 'warn' },
    },
  })
  assert.deepEqual(settings.policy.packs, ['core.git', 'core.filesystem'])
  assert.equal(settings.policy.defaultMode, 'deny')
  assert.equal(settings.policy.observeUntil, '2026-11-30')
})

await check('paths land under DSH_HOME', () => {
  const env = { DSH_HOME: path.join(os.tmpdir(), 'dsh-test-home') }
  assert.equal(
    policyPath(env),
    path.join(env.DSH_HOME, 'dsh-shell-dcg', 'generated', 'policy.toml'),
  )
  assert.equal(auditDir(env), path.join(env.DSH_HOME, 'dsh-shell-dcg', 'audit'))
})

await check('extractCommand reads command, then script_path', () => {
  const { settings } = normalizeConfig({})
  assert.equal(extractCommand(settings, { command: ' ls ' }), ' ls ')
  assert.deepEqual(extractCommand(settings, { script_path: '/tmp/x.sh' }), {
    scriptPath: '/tmp/x.sh',
  })
  assert.equal(extractCommand(settings, { command: '   ', workdir: '.' }), undefined)
  assert.equal(extractCommand(settings, undefined), undefined)
})

await check('compareVersions orders dotted versions', () => {
  assert.ok(compareVersions('0.17.0', '0.16.0') > 0)
  assert.ok(compareVersions('0.16.0', '0.16.0') === 0)
  assert.ok(compareVersions('0.9.9', '0.16.0') < 0)
  assert.ok(compareVersions('0.17.0-rc.1', '0.17.0') === 0)
})

// ---------------------------------------------------------------- policy ----

await check(
  'the default policy enables the two documented pack groups and leaves the mode to dcg',
  () => {
    const { settings } = normalizeConfig({})
    const text = policyToml(settings)
    assert.match(text, /Generated by dsh-shell-dcg/)
    assert.match(text, /\[packs\]\nenabled = \["database", "package_managers"\]/)
    assert.ok(!text.includes('[policy]'))
    assert.ok(!text.includes('default_mode'))
  },
)

await check('policy renders packs, modes, and the observe window', () => {
  const { settings } = normalizeConfig({
    policy: {
      packs: ['core.git', 'windows.filesystem'],
      defaultMode: 'ask',
      observeUntil: '2026-11-30',
      packModes: { 'core.git': 'warn' },
    },
  })
  const text = policyToml(settings)
  assert.match(text, /\[packs\]\nenabled = \["core\.git", "windows\.filesystem"\]/)
  assert.match(text, /\[policy\]\ndefault_mode = "ask"\nobserve_until = "2026-11-30"/)
  assert.match(text, /\[policy\.packs\]\n"core\.git" = "warn"/)
})

// ------------------------------------------------------------- dcg argv ----

await check('argv matches the documented invocation', () => {
  assert.deepEqual(
    buildTestArgs({ dialect: 'posix', policyPath: 'C:\\p\\policy.toml', agentName: 'dsh' }),
    [
      '--robot',
      'test',
      '--stdin',
      '--format',
      'json',
      '--dialect',
      'posix',
      '--config',
      'C:\\p\\policy.toml',
      '--agent',
      'dsh',
    ],
  )
  assert.deepEqual(buildTestArgs({ dialect: 'ps' }), [
    '--robot',
    'test',
    '--stdin',
    '--format',
    'json',
    '--dialect',
    'ps',
  ])
})

await check('cleanEnv strips DCG_* so a shell cannot bypass the gate', () => {
  const env = cleanEnv({ DCG_BYPASS: '1', DCG_CONFIG: 'x', PATH: '/bin', HOME: '/home/me' })
  assert.deepEqual(env, { PATH: '/bin', HOME: '/home/me' })
})

await check("cleanEnv drops dcg's own switches and keeps the rest", () => {
  const env = cleanEnv({
    PATH: '/bin',
    DCG_BYPASS: '1',
    dcg_config: '/tmp/policy.toml',
    DEEPSEEK_API_KEY: 'sk-live',
    DSH_HOME: '/home/me/.dsh',
  })
  // The switches are what a caller could use to decide its own verdict; the
  // rest of the environment is inherited on purpose.
  assert.deepEqual(env, { PATH: '/bin', DEEPSEEK_API_KEY: 'sk-live', DSH_HOME: '/home/me/.dsh' })
})

// ------------------------------------------------------------- verdicts ----

await check('parseVerdict accepts a known decision', () => {
  const parsed = parseVerdict({
    code: 1,
    stdout: JSON.stringify({
      decision: 'deny',
      rule_id: 'core.git:reset-hard',
      severity: 'critical',
      reason: 'nope',
    }),
  })
  assert.equal(parsed.ok, true)
  assert.equal(parsed.verdict.rule_id, 'core.git:reset-hard')
})

await check('parseVerdict rejects unknown decisions, junk, and silence', () => {
  assert.equal(parseVerdict({ code: 0, stdout: '{"decision":"maybe"}' }).ok, false)
  assert.equal(parseVerdict({ code: 0, stdout: 'not json' }).ok, false)
  assert.equal(parseVerdict({ code: 0, stdout: '   ' }).ok, false)
  assert.equal(parseVerdict({ code: 0, stdout: '[]' }).ok, false)
  assert.equal(parseVerdict({ code: 0, stdout: '{"rule_id":"x"}' }).ok, false)
})

await check('parseVerdict separates a broken policy from a matched rule', () => {
  const parsed = parseVerdict({
    code: 3,
    stdout: JSON.stringify({
      decision: 'deny',
      error: {
        kind: 'configuration_error',
        message: 'invalid TOML at line 2: unknown variant `off`',
      },
    }),
  })
  assert.equal(parsed.ok, false)
  assert.equal(parsed.configError, true)
  assert.match(parsed.reason, /unknown variant/)
})

await check('mapDecision honours the configured actions', () => {
  const strict = normalizeConfig({ onAsk: 'deny', onWarn: 'ask' }).settings
  assert.equal(mapDecision('allow', strict), 'allow')
  assert.equal(mapDecision('deny', strict), 'deny')
  assert.equal(mapDecision('ask', strict), 'deny')
  assert.equal(mapDecision('warn', strict), 'ask')
  assert.equal(mapDecision('log', strict), 'ask')
  assert.equal(mapDecision('indeterminate', strict), 'deny')
  assert.equal(mapDecision('something-new', strict), 'deny')

  const lenient = normalizeConfig({ failClosed: false, onAsk: 'allow' }).settings
  assert.equal(mapDecision('ask', lenient), 'allow')
  assert.equal(mapDecision('indeterminate', lenient), 'allow')
})

await check('reasonFor names the rule and stays bounded', () => {
  const text = reasonFor(
    {
      decision: 'deny',
      rule_id: 'core.git:reset-hard',
      severity: 'critical',
      reason: 'destroys work',
    },
    '0.17.0',
  )
  assert.match(text, /core\.git:reset-hard/)
  assert.match(text, /dcg 0\.17\.0/)
  assert.ok(text.length <= 1200)
  const long = reasonFor({ decision: 'deny', reason: 'x'.repeat(5000) })
  assert.ok(long.length <= 1201)
})

// -------------------------------------------------------------- process ----

await check('resolveBinary prefers an existing configured path', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-'))
  const binary = path.join(directory, 'dcg')
  fs.writeFileSync(binary, '')
  const resolved = resolveBinary({ preferManaged: false, dcgPath: binary })
  assert.equal(resolved.path, binary)
  assert.equal(resolved.source, 'config')

  const missing = resolveBinary(
    { preferManaged: false, dcgPath: path.join(directory, 'nope') },
    { PATH: '' },
  )
  assert.equal(missing.path, undefined)
  assert.ok(missing.considered.length >= 1)
  fs.rmSync(directory, { recursive: true, force: true })
})

await check('runDcg captures stdout from a real child process', async () => {
  const result = await runDcg(process.execPath, ['-e', 'process.stdout.write("hello")'], {
    timeoutMs: 10000,
  })
  assert.equal(result.failure, undefined)
  assert.equal(result.stdout, 'hello')
  assert.equal(result.code, 0)
})

await check('runDcg reports a timeout instead of hanging', async () => {
  const started = Date.now()
  const result = await runDcg(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    timeoutMs: 300,
  })
  assert.match(String(result.failure), /timed out/)
  assert.ok(Date.now() - started < 4000)
})

await check('runDcg surfaces a missing executable', async () => {
  const result = await runDcg(path.join(os.tmpdir(), 'definitely-not-dcg'), [], { timeoutMs: 1000 })
  assert.match(String(result.failure), /cannot/)
})

await check('createLimiter never exceeds the cap', async () => {
  const limit = createLimiter(2)
  let active = 0
  let peak = 0
  await Promise.all(
    Array.from({ length: 8 }, () =>
      limit(async () => {
        active += 1
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 10))
        active -= 1
      }),
    ),
  )
  assert.equal(peak, 2)
})

// ------------------------------------------------------------ script_path ----

const scriptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-script-'))

await check('resolveScriptTarget follows bash: relative to workdir, then session cwd', () => {
  const session = path.join(scriptDir, 'workspace')
  assert.equal(
    resolveScriptTarget('scripts/x.sh', undefined, session),
    path.join(session, 'scripts', 'x.sh'),
  )
  assert.equal(resolveScriptTarget('x.sh', 'sub', session), path.join(session, 'sub', 'x.sh'))
  const absolute = path.join(scriptDir, 'abs.sh')
  assert.equal(resolveScriptTarget(absolute, 'ignored', session), absolute)
  assert.equal(resolveWorkdir(undefined, session), session)
})

await check('readScript returns the text bash would run', () => {
  const file = path.join(scriptDir, 'ok.sh')
  fs.writeFileSync(file, 'echo hi\nrm -rf ./build\n', 'utf8')
  const read = readScript(file)
  assert.equal(read.ok, true)
  assert.match(read.text, /rm -rf \.\/build/)
  assert.equal(read.bytes, fs.statSync(file).size)
})

await check('readScript refuses what it cannot judge faithfully', () => {
  const missing = readScript(path.join(scriptDir, 'nope.sh'))
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /cannot stat/)

  assert.match(readScript(scriptDir).reason, /directory/)

  const binary = path.join(scriptDir, 'binary.bin')
  fs.writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x00, 0x01]))
  assert.match(readScript(binary).reason, /NUL/)

  const empty = path.join(scriptDir, 'empty.sh')
  fs.writeFileSync(empty, '')
  assert.match(readScript(empty).reason, /empty/)

  const big = path.join(scriptDir, 'big.sh')
  fs.writeFileSync(big, 'x'.repeat(64))
  assert.match(readScript(big, 16).reason, /over the 16-byte limit/)
})

fs.rmSync(scriptDir, { recursive: true, force: true })

// ------------------------------------------------------------------ zip ----

/** Build a minimal ZIP in memory so the reader is tested without a fixture. */
function buildZip(entries) {
  const parts = []
  const central = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const payload =
      entry.deflate === true ? zlib.deflateRawSync(entry.data) : Buffer.from(entry.data)
    const method = entry.deflate === true ? 8 : 0

    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)

    const directory = Buffer.alloc(46)
    directory.writeUInt32LE(0x02014b50, 0)
    directory.writeUInt16LE(20, 4)
    directory.writeUInt16LE(method, 10)
    directory.writeUInt32LE(payload.length, 20)
    directory.writeUInt32LE(entry.data.length, 24)
    directory.writeUInt16LE(name.length, 28)
    directory.writeUInt32LE(offset, 42)

    parts.push(local, name, payload)
    central.push(directory, name)
    offset += local.length + name.length + payload.length
  }

  const localPart = Buffer.concat(parts)
  const centralPart = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralPart.length, 12)
  end.writeUInt32LE(localPart.length, 16)
  return Buffer.concat([localPart, centralPart, end])
}

await check('zip reader finds the binary, stored or deflated', () => {
  for (const deflate of [false, true]) {
    const zip = buildZip([
      { name: 'README.md', data: Buffer.from('hi'), deflate },
      { name: 'dcg-v0.17.0/dcg.exe', data: Buffer.from('MZ fake binary'), deflate },
    ])
    const found = extractNamed(zip, ['dcg.exe'])
    assert.equal(found.ok, true, `deflate=${String(deflate)}`)
    assert.equal(found.name, 'dcg-v0.17.0/dcg.exe')
    assert.equal(found.data.toString('utf8'), 'MZ fake binary')
  }
})

await check('zip reader reports what it cannot use', () => {
  const zip = buildZip([{ name: 'only.txt', data: Buffer.from('x') }])
  const missing = extractNamed(zip, ['dcg.exe'])
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /no dcg\.exe in the archive/)

  assert.equal(listEntries(Buffer.from('not a zip at all')).ok, false)

  const truncated = zip.subarray(0, 40)
  assert.equal(listEntries(truncated).ok, false)

  const listed = listEntries(zip)
  assert.equal(listed.ok, true)
  assert.equal(listed.entries.length, 1)
  assert.equal(readEntry(zip, listed.entries[0]).data.toString('utf8'), 'x')
})

// ------------------------------------------------------------------ install ----

await check('every pinned target carries a 64-hex digest', () => {
  const keys = Object.keys(TARGETS)
  assert.ok(keys.includes('win32-x64'))
  for (const [key, target] of Object.entries(TARGETS)) {
    assert.match(target.sha256, /^[0-9a-f]{64}$/, key)
    assert.ok(
      target.asset.includes(key.split('-')[0]) || /windows|linux|apple/.test(target.asset),
      key,
    )
  }
  assert.equal(targetFor('win32', 'x64').asset, 'dcg-x86_64-pc-windows-msvc.zip')
  assert.equal(targetFor('plan9', 'mips'), undefined)
  assert.match(releaseUrl('0.17.0', 'x.zip'), /releases\/download\/v0\.17\.0\/x\.zip$/)
})

await check('install refuses a download whose digest does not match', async () => {
  const fakeFetch = async () => ({
    ok: true,
    headers: { get: () => null },
    arrayBuffer: async () => Buffer.from('tampered archive'),
  })
  const result = await installManaged({ platform: 'win32', arch: 'x64', fetchImpl: fakeFetch })
  assert.equal(result.ok, false)
  assert.match(result.reason, /checksum mismatch/)
})

await check('install refuses an uncovered platform and a dead URL', async () => {
  assert.match(
    (await installManaged({ platform: 'plan9', arch: 'mips' })).reason,
    /no pinned dcg build/,
  )

  const failing = async () => ({ ok: false, status: 404, headers: { get: () => null } })
  assert.match(
    (await installManaged({ platform: 'win32', arch: 'x64', fetchImpl: failing })).reason,
    /answered 404/,
  )

  const throwing = async () => {
    throw new Error('offline')
  }
  assert.match(
    (await installManaged({ platform: 'win32', arch: 'x64', fetchImpl: throwing })).reason,
    /cannot reach/,
  )
})

await check('install writes only after the digest checks out', async () => {
  // A matching archive: fake the asset by pinning a digest of known bytes.
  const archive = buildZip([{ name: 'dcg.exe', data: Buffer.from('binary'), deflate: true }])
  const expected = digestOf(archive)
  assert.equal(expected, digestOf(archive))

  const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-install-'))
  const fakeFetch = async () => ({
    ok: true,
    headers: { get: () => null },
    arrayBuffer: async () => archive,
  })
  try {
    // The real table will not match this synthetic archive, so the refusal itself
    // proves nothing is written before verification.
    const refused = await installManaged({
      env: { DSH_HOME: scratchHome },
      platform: 'win32',
      arch: 'x64',
      fetchImpl: fakeFetch,
    })
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /checksum mismatch/)
    const binRoot = path.join(scratchHome, 'dsh-shell-dcg', 'bin')
    assert.equal(fs.existsSync(binRoot), false)
  } finally {
    fs.rmSync(scratchHome, { recursive: true, force: true })
  }
})

await check('install gives up on a stalled download', async () => {
  const stalled = async () => {
    const error = new Error('The operation was aborted due to timeout')
    error.name = 'TimeoutError'
    throw error
  }
  const result = await installManaged({
    platform: 'win32',
    arch: 'x64',
    fetchImpl: stalled,
    timeoutMs: 50,
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /download gave up after 50 ms/)
  assert.match(result.reason, /dcgPath/)
})

// ----------------------------------------------------------------- audit ----

await check('the log writes and shows warnings and up by default', () => {
  const { settings, warnings } = normalizeConfig({})
  assert.equal(settings.audit.record, 'warn')
  assert.deepEqual(settings.audit.decisions, ['warn', 'ask', 'deny'])
  assert.equal(settings.audit.limit, 20)
  assert.deepEqual(warnings, [])
})

await check('an unknown level, level list or count falls back to its default', () => {
  const { settings, warnings } = normalizeConfig({
    audit: { record: 'block', limit: 500, decisions: ['deny', 'nope'] },
  })
  assert.equal(settings.audit.record, 'warn')
  assert.equal(settings.audit.limit, 20)
  // The level it does know survives; the one it does not is reported and dropped.
  assert.deepEqual(settings.audit.decisions, ['deny'])
  assert.equal(warnings.length, 3)
})

await check('an empty level list stays empty: it means show nothing', () => {
  const { settings, warnings } = normalizeConfig({ audit: { decisions: [] } })
  assert.deepEqual(settings.audit.decisions, [])
  assert.deepEqual(warnings, [])
})

await check('a record sits at the level a reader would sort it into', () => {
  assert.equal(levelOf({ decision: 'allow' }), 'allow')
  assert.equal(levelOf({ decision: 'log' }), 'allow', 'log is the softest allow')
  assert.equal(levelOf({ decision: 'warn' }), 'warn')
  assert.equal(levelOf({ decision: 'ask' }), 'ask')
  assert.equal(levelOf({ decision: 'deny' }), 'deny')
  assert.equal(
    levelOf({ decision: 'indeterminate' }),
    'deny',
    'indeterminate is refused fail-closed',
  )
  assert.equal(levelOf({ event: 'not-ready' }), 'deny')
  assert.equal(levelOf({ event: 'decision', error: 'dcg crashed' }), 'deny')
  assert.equal(levelOf({ event: 'script-path', bytes: 120 }), 'warn')
})

await check('the record threshold drops everything below it', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-audit-'))
  const settings = normalizeConfig({ audit: { record: 'deny' } }).settings
  const sink = createAudit(settings, { DSH_HOME: home })
  sink.record({ event: 'decision', decision: 'allow' })
  sink.record({ event: 'decision', decision: 'log' })
  sink.record({ event: 'decision', decision: 'warn' })
  sink.record({ event: 'decision', decision: 'deny', ruleId: 'core.git:reset-hard' })

  const file = path.join(home, 'dsh-shell-dcg', 'audit', `${localDay(new Date())}.jsonl`)
  const kept = fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
  assert.equal(kept.length, 1)
  assert.equal(JSON.parse(kept[0]).ruleId, 'core.git:reset-hard')
  fs.rmSync(home, { recursive: true, force: true })
})

await check('the summary takes the levels and the count it is asked for', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-audit-'))
  const settings = normalizeConfig({}).settings
  const dir = path.join(home, 'dsh-shell-dcg', 'audit')
  fs.mkdirSync(dir, { recursive: true })
  const rows = []
  for (let index = 0; index < 30; index += 1) {
    rows.push(
      JSON.stringify({
        ts: `2099-01-03T00:00:${String(index).padStart(2, '0')}.000Z`,
        event: 'decision',
        decision: index % 2 === 0 ? 'deny' : 'allow',
        n: index,
      }),
    )
  }
  fs.writeFileSync(path.join(dir, '2099-01-03.jsonl'), `${rows.join('\n')}\n`, 'utf8')

  const capped = summarizeAudit(
    settings,
    { DSH_HOME: home },
    { decisions: ['allow', 'deny'], limit: 20 },
  )
  assert.equal(capped.recent.length, 20, 'the count caps the merged list')
  assert.equal(capped.recent[19].n, 29, 'newest last')
  assert.equal(capped.lines, 30, 'the total covers the levels that were filtered out')

  const denials = summarizeAudit(settings, { DSH_HOME: home }, { decisions: ['deny'] })
  assert.equal(denials.recent.length, 15)

  const none = summarizeAudit(settings, { DSH_HOME: home }, { decisions: [] })
  assert.deepEqual(none.recent, [], 'an empty selection shows nothing')
  assert.equal(none.lines, 30, 'and still reports how much is in the log')

  fs.rmSync(home, { recursive: true, force: true })
})

await check('audit trims the oldest entries when past the cap', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-audit-'))
  const settings = normalizeConfig({ audit: { retentionEntries: 10 } }).settings
  const dir = path.join(home, 'dsh-shell-dcg', 'audit')
  fs.mkdirSync(dir, { recursive: true })

  const day = path.join(dir, '2099-01-01.jsonl')
  const seeded = Array.from({ length: 15 }, (_, index) =>
    JSON.stringify({
      ts: `2099-01-01T00:00:${String(index).padStart(2, '0')}Z`,
      event: 'decision',
      n: index,
    }),
  )
  fs.writeFileSync(day, `${seeded.join('\n')}\n`, 'utf8')

  // A fresh sink prunes once, before its first append.
  createAudit(settings, { DSH_HOME: home }).record({ event: 'decision', n: 15 })

  const kept = fs
    .readFileSync(day, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
  assert.equal(kept.length, 10)
  assert.equal(JSON.parse(kept[0]).n, 5)
  assert.equal(JSON.parse(kept[9]).n, 14)

  fs.rmSync(home, { recursive: true, force: true })
})

await check('audit surfaces the recorded command in the summary', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-shell-dcg-audit-'))
  const settings = normalizeConfig({}).settings
  assert.equal(settings.audit.keepCommandText, true, 'commands are recorded by default')

  const dir = path.join(home, 'dsh-shell-dcg', 'audit')
  fs.mkdirSync(dir, { recursive: true })
  const day = path.join(dir, '2099-01-02.jsonl')
  fs.writeFileSync(
    day,
    `${JSON.stringify({ ts: '2099-01-02T03:04:05.000Z', event: 'decision', tool: 'ops_bash', decision: 'deny', command: 'rm -rf ./build' })}\n`,
    'utf8',
  )

  const summary = summarizeAudit(settings, { DSH_HOME: home })
  assert.equal(summary.recent.length, 1)
  assert.equal(summary.recent[0].command, 'rm -rf ./build')
  fs.rmSync(home, { recursive: true, force: true })
})

await check('the matched line is found by byte offset, not by character', () => {
  // `dcg` reports matched_span as byte offsets; slicing the string would land
  // inside a multi-byte character on this line.
  assert.equal(matchedLine('echo 中文 && rm -rf ./build', [18, 21]), 'echo 中文 && rm -rf ./build')
  assert.equal(matchedLine('#!/bin/bash\nset -e\nrm -rf ./build\n', [24, 27]), 'rm -rf ./build')
  assert.equal(matchedLine('ls -la\n', [0, 2]), 'ls -la')
  // A span that does not fit is not guessed at.
  assert.equal(matchedLine('ls', [0, 99]), undefined)
  assert.equal(matchedLine('ls', [3, 1]), undefined)
  assert.equal(matchedLine('ls', undefined), undefined)
})

await check('the audit copy masks credentials', () => {
  const cases = [
    ['curl -H "Authorization: Bearer abc123def456" https://x', /Bearer \*\*\*/],
    ['export OPENAI_API_KEY=sk-abcdef1234567890', /OPENAI_API_KEY=\*\*\*/],
    ['psql postgres://alice:s3cret@db/prod', /postgres:\/\/alice:\*\*\*@db\/prod/],
    [
      'git clone https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/x',
      /https:\/\/\*\*\*@github/,
    ],
    ['npm config set //registry/:_authToken=abc123', /_authToken=\*\*\*/],
    ['tool --password hunter2 --api-key k-123456', /--password \*\*\* --api-key \*\*\*/],
  ]
  for (const [input, pattern] of cases) assert.match(redactSecrets(input), pattern, input)
  // Ordinary text must survive untouched, including the word "token" in prose.
  assert.equal(redactSecrets('ls -la'), 'ls -la')
  assert.equal(redactSecrets('git commit -m "add tokenizer"'), 'git commit -m "add tokenizer"')
  assert.equal(redactSecrets(''), '')
})

// ---------------------------------------------------- binary verification ----

await check('a learned digest turns the next check into a table lookup', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-'))
  const env = { DSH_HOME: home }
  const binary = path.join(home, 'dcg')
  fs.writeFileSync(binary, 'pretend binary\n')
  const digest = binaryDigest(binary)

  // Nothing learned yet, and downloads are off: the answer is "unknown".
  const first = await verifyBinary({
    version: '9.9.9',
    binaryPath: binary,
    env,
    allowDownload: false,
  })
  assert.equal(first.ok, false)
  assert.equal(first.source, 'none')

  remember({
    version: '9.9.9',
    key: platformKey(),
    entry: { asset: 'x.zip', archiveSha256: 'a', binarySha256: digest },
    env,
  })
  const second = await verifyBinary({
    version: '9.9.9',
    binaryPath: binary,
    env,
    allowDownload: false,
  })
  assert.equal(second.ok, true)
  assert.equal(second.source, 'cache')
  assert.equal(second.actual, digest)

  remember({
    version: '9.9.8',
    key: platformKey(),
    entry: { asset: 'x.zip', archiveSha256: 'a', binarySha256: 'deadbeef' },
    env,
  })
  const third = await verifyBinary({
    version: '9.9.8',
    binaryPath: binary,
    env,
    allowDownload: false,
  })
  assert.equal(third.ok, false)
  assert.match(third.reason, /不匹配/)

  if (process.platform !== 'win32') {
    assert.equal(
      fs.statSync(cachePath(env)).mode & 0o777,
      0o600,
      'the learned table belongs to this user',
    )
  }
  fs.rmSync(home, { recursive: true, force: true })
})

// ----------------------------------------------------------------- go/no ----

const failed = results.filter((result) => !result.ok)
process.stdout.write(`\n${results.length - failed.length}/${results.length} passed\n`)
if (failed.length > 0) process.exitCode = 1
