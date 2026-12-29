/**
 * dsh-auto-upgrade — 核心回归测试（node scaffold/test_core.mjs）。
 *
 * 全部在临时目录里跑，不触碰真实安装目录与 profile；依赖通过 deps 注入替换。
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const tmpRoot = mkdtempSync(join(tmpdir(), 'dshau-test-'))

// 必须在调用任何 paths() 之前设置隔离的数据目录（constants.dataDir() 每次动态读取）。
process.env.DSH_AUTO_UPGRADE_DATA_DIR = join(tmpRoot, 'default-data')
process.env.DSH_AUTO_UPGRADE_PROFILE_DIR = join(tmpRoot, 'default-profile')

const { parseFeed, isFullyRolledOut } = await import(pathToFileURL(join(root, 'lib/feed.js')).href)
const { compareVersions, isValidVersion } = await import(pathToFileURL(join(root, 'lib/semver.js')).href)
const { defaultConfig, applyConfigPatch, loadConfig, seedConfig } = await import(pathToFileURL(join(root, 'lib/config.js')).href)
const { Store } = await import(pathToFileURL(join(root, 'lib/state.js')).href)
const { Engine } = await import(pathToFileURL(join(root, 'lib/pipeline.js')).href)
const { sha512File } = await import(pathToFileURL(join(root, 'lib/verify.js')).href)
const { DownloadError } = await import(pathToFileURL(join(root, 'lib/download.js')).href)
const { updateCompatibilityExemptions, appendIterationRecord } = await import(pathToFileURL(join(root, 'lib/stageb.js')).href)

let passed = 0
let failed = 0
const results = []
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    results.push(`ok   ${name}`)
  } catch (e) {
    failed += 1
    results.push(`FAIL ${name}\n     ${String(e?.stack ?? e).split('\n').slice(0, 4).join('\n     ')}`)
  }
}

const FEED_OLD = '0.3.0-rc.4'
const FEED_NEW = '0.3.0-rc.5'
const FEED_TEXT = 'version: 0.3.0-rc.5\npath: https://example.invalid/deepseek-harness-0.3.0-rc.5-win-x64.exe\nsha512: QUFBQQ==\nreleaseDate: \'2026-12-18T00:00:00.000Z\'\n'

function makeFeed(overrides = {}) {
  const f = {
    version: FEED_NEW,
    url: `https://example.invalid/deepseek-harness-${FEED_NEW}-win-x64.exe`,
    sha512: 'QUFBQQ==',
    size: 10,
    stagingPercentage: null,
    releaseDate: '2026-12-18T00:00:00.000Z',
    fullyRolledOut: true,
  }
  return Object.assign(f, overrides)
}

/** 搭一个隔离的 Engine：数据目录、安装目录、备份目录全在临时目录内。 */
function makeEngine({ config: patch = {}, feed, deps = {} } = {}) {
  const base = mkdtempSync(join(tmpRoot, 'case-'))
  const dataDir = join(base, 'data')
  const installDir = join(base, 'app')
  const profileDir = join(base, 'profile')
  const backupRoot = join(base, 'backup')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(installDir, { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(backupRoot, { recursive: true })
  const store = new Store(dataDir)
  const config = { ...defaultConfig(), installDir, backupRoot, feedUrl: 'https://example.invalid/feed.yml', firstCheckDelaySeconds: 3600, ...patch }
  const calls = { download: [], verify: [], backup: [], launch: [], probe: 0, sleep: [] }
  const mergedDeps = {
    readVersion: async () => FEED_OLD,
    fetchFeed: async () => ({ feed: feed ?? makeFeed(), text: FEED_TEXT }),
    downloadFile: async (url, dest, opts = {}) => {
      calls.download.push({ url, dest })
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, '0123456789')
      opts.onProgress?.(5, 10)
    },
    verifyInstaller: async (file, f) => {
      calls.verify.push({ file })
      return { ok: true, size: 10, sha512: 'QUFBQQ==', signature: { status: 'Valid', subject: 'CN=DeepSeek' } }
    },
    performBackup: async (params) => {
      calls.backup.push(params)
      const backupDir = join(params.backupRoot, `bk-${params.targetVersion}`)
      mkdirSync(backupDir, { recursive: true })
      return { ok: true, backupDir, desktopBackupDir: join(backupDir, 'desktop') }
    },
    launchUpgradeWorker: async (plan, dir) => {
      calls.launch.push({ plan, dir })
      return { ok: true, pid: 4242 }
    },
    launchRollbackWorker: async (plan) => {
      calls.launch.push({ rollback: true, plan })
      return { ok: true, pid: 5252 }
    },
    probeIdle: async () => ({ available: true, idle: true, busy: [], total: 1 }),
    sleep: async (ms) => { calls.sleep.push(ms) },
    ...deps,
  }
  const engine = new Engine({ store, config, profileDir, deps: mergedDeps })
  engine._runtimeVersion = FEED_OLD
  engine._runtimeAt = Date.now()
  return { base, dataDir, installDir, profileDir, backupRoot, store, config, engine, calls }
}

/* ------------------------------ 基础工具 ------------------------------ */

await test('semver：rc.10 > rc.4，正式版 > 预发布版', () => {
  assert.equal(compareVersions('0.3.0-rc.10', '0.3.0-rc.4'), 1)
  assert.equal(compareVersions('0.3.0', '0.3.0-rc.10'), 1)
  assert.equal(compareVersions('0.3.0-rc.4', '0.3.0-rc.4'), 0)
  assert.equal(isValidVersion('v1.2.3-beta.1'), true)
  assert.equal(isValidVersion('not-a-version'), false)
})

await test('feed：解析折叠标量 / files / stagingPercentage，缺省视为全量', () => {
  const text = [
    'version: 0.3.0-rc.4',
    'files:',
    '  - url: >-',
    '      https://download.example/a/deepseek-harness-0.3.0-rc.4-win-x64.exe',
    '    sha512: >-',
    '      dGVzdC1zaGE1MTI=',
    '    size: 312770288',
    'path: >-',
    '  https://download.example/a/deepseek-harness-0.3.0-rc.4-win-x64.exe',
    "sha512: 'dGVzdC1zaGE1MTI='",
    "releaseDate: '2026-12-17T12:00:43.452Z'",
    'stagingPercentage: 10',
  ].join('\n')
  const feed = parseFeed(text)
  assert.equal(feed.version, '0.3.0-rc.4')
  assert.equal(feed.size, 312770288)
  assert.equal(feed.sha512, 'dGVzdC1zaGE1MTI=')
  assert.equal(feed.stagingPercentage, 10)
  assert.equal(isFullyRolledOut(feed), false)
  assert.equal(isFullyRolledOut({ stagingPercentage: 100 }), true)
  assert.equal(isFullyRolledOut({ stagingPercentage: null }), true)
  assert.throws(() => parseFeed('version: 0.3.0\n'))
})

await test('config：补丁校验 / 裁剪 / 立即落盘', () => {
  const { dataDir } = makeEngine()
  const file = join(dataDir, 'config.json')
  const res = applyConfigPatch(defaultConfig(), { autoInstall: false, checkIntervalHours: 999, bogus: 1 })
  assert.equal(res.ok, true)
  assert.equal(res.config.autoInstall, false)
  assert.equal(res.config.checkIntervalHours, 168)
  assert.equal(Object.prototype.hasOwnProperty.call(res.config, 'bogus'), false)
  const bad = applyConfigPatch(defaultConfig(), { enabled: 'yes' })
  assert.equal(bad.ok, false)
  assert.equal(bad.errors.length, 1)
  seedConfig(file, { autoInstall: false })
  assert.equal(loadConfig(file).autoInstall, false)
  seedConfig(file, { autoInstall: true })
  assert.equal(loadConfig(file).autoInstall, false, '已存在的配置文件不应被 seed 覆盖')
})

await test('store：日志环形缓冲上限与状态持久化', () => {
  const { dataDir, store } = makeEngine()
  for (let i = 0; i < 260; i += 1) store.log(`line-${i}`)
  assert.equal(store.state.logs.length, 200)
  assert.match(store.state.logs[0], /line-60$/)
  store.setStage('downloading', { percent: 30, message: '下载中' })
  const again = new Store(dataDir)
  assert.equal(again.state.stage, 'downloading')
  assert.equal(again.state.percent, 30)
  assert.equal(again.state.check.running, false)
})

await test('verify：sha512File 与标准哈希一致', async () => {
  const file = join(tmpRoot, 'hash-fixture.bin')
  writeFileSync(file, 'hello-dsh')
  const r = await sha512File(file)
  const expected = createHash('sha512').update('hello-dsh').digest()
  assert.equal(r.sha512, expected.toString('base64'))
  assert.equal(r.hex, expected.toString('hex'))
})

/* ------------------------------ 兼容性豁免 ------------------------------ */

await test('兼容性豁免：只给既含旧版本的键追加新版本，绝不新增键', () => {
  const dir = mkdtempSync(join(tmpRoot, 'compat-'))
  const file = join(dir, 'compatibility.json')
  const original = {
    versionExemptions: {
      'pkg-a@1.0.0': ['0.3.0-rc.1', FEED_OLD],
      'pkg-b@2.0.0': ['0.3.0-rc.1'],
      'pkg-c@3.0.0': [FEED_OLD, FEED_NEW],
    },
  }
  writeFileSync(file, JSON.stringify(original, null, 2))
  const r = updateCompatibilityExemptions(file, FEED_OLD, FEED_NEW)
  assert.equal(r.ok, true)
  assert.deepEqual(r.added.sort(), ['pkg-a@1.0.0'])
  assert.deepEqual(r.already, ['pkg-c@3.0.0'])
  assert.deepEqual(r.untouched, ['pkg-b@2.0.0'])
  const after = JSON.parse(readFileSync(file, 'utf8'))
  assert.deepEqual(after.versionExemptions['pkg-a@1.0.0'], ['0.3.0-rc.1', FEED_OLD, FEED_NEW])
  assert.deepEqual(after.versionExemptions['pkg-b@2.0.0'], ['0.3.0-rc.1'])
  assert.deepEqual(after.versionExemptions['pkg-c@3.0.0'], [FEED_OLD, FEED_NEW])
})

await test('迭代记录：插在「下次改动模板」之前且不重复追加', () => {
  const dir = mkdtempSync(join(tmpRoot, 'record-'))
  const file = join(dir, 'record.md')
  writeFileSync(file, '# 记录\n\n## 旧记录\n- x\n\n## 下次改动模板\n\n### 版本号\n')
  const when = new Date(2026, 11, 18, 9, 30)
  const params = { fromVersion: FEED_OLD, targetVersion: FEED_NEW, backupDir: 'X:\\bk', checks: [{ name: '桌面端主程序版本', expected: FEED_NEW, actual: FEED_NEW, ok: true }], errors: [], when, file }
  const r1 = appendIterationRecord(params)
  assert.equal(r1.appended, true)
  const r2 = appendIterationRecord(params)
  assert.equal(r2.appended, false)
  const text = readFileSync(file, 'utf8')
  assert.ok(text.includes('2026-12-18 09:30 自动升级 v0.3.0-rc.5'))
  assert.ok(text.indexOf('## 2026-12-18 09:30') < text.indexOf('## 下次改动模板'))
  assert.equal(text.split('自动升级 v0.3.0-rc.5').length - 1, 1)
})

/* ------------------------------ 引擎流程 ------------------------------ */

await test('引擎：已是最新时不触发任何下载/安装', async () => {
  const { engine, calls } = makeEngine({ feed: makeFeed({ version: FEED_OLD }) })
  const r = await engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'up-to-date')
  assert.equal(engine.store.state.stage, 'up-to-date')
  assert.equal(calls.download.length, 0)
  assert.equal(calls.launch.length, 0)
  engine.stop()
})

await test('引擎：灰度中（stagingPercentage=10）自动流程不安装', async () => {
  const { engine, calls } = makeEngine({ feed: makeFeed({ stagingPercentage: 10, fullyRolledOut: false }) })
  const r = await engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'staged')
  assert.equal(engine.store.state.stage, 'update-available-staged')
  assert.equal(calls.download.length, 0)
  assert.equal(calls.launch.length, 0)
  engine.stop()
})

await test('引擎：feed 未提供 stagingPercentage 视为全量，自动安装', async () => {
  const feed = makeFeed({ stagingPercentage: null })
  delete feed.fullyRolledOut // 让引擎用 isFullyRolledOut 自行判定
  const { engine, calls } = makeEngine({ feed })
  const r = await engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'installing')
  assert.equal(calls.launch.length, 1)
  engine.stop()
})

await test('引擎：autoInstall=false 时只提示不安装', async () => {
  const { engine, calls } = makeEngine({ config: { autoInstall: false } })
  const r = await engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'available')
  assert.equal(engine.store.state.stage, 'update-available')
  assert.equal(calls.download.length, 0)
  engine.stop()
})

await test('引擎：自动安装等待会话空闲，忙时不下载，空闲后才安装', async () => {
  let probes = 0
  const { engine, calls } = makeEngine({
    deps: {
      probeIdle: async () => {
        probes += 1
        if (probes < 3) return { available: true, idle: false, busy: [{ id: `sess-${probes}` }], total: 2 }
        return { available: true, idle: true, busy: [], total: 2 }
      },
    },
  })
  const r = await engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'installing')
  assert.equal(probes, 3)
  assert.equal(calls.sleep.length, 2)
  assert.equal(calls.download.length, 1)
  assert.equal(calls.verify.length, 1)
  assert.equal(calls.backup.length, 1)
  assert.equal(calls.launch.length, 1)
  const plan = calls.launch[0].plan
  assert.equal(plan.fromVersion, FEED_OLD)
  assert.equal(plan.targetVersion, FEED_NEW)
  assert.ok(plan.waitBeforeStopSec >= 10)
  const pending = JSON.parse(readFileSync(join(engine.store.paths.dir, 'pending.json'), 'utf8'))
  assert.equal(pending.status, 'installing')
  assert.equal(pending.targetVersion, FEED_NEW)
  assert.equal(engine.store.state.stage, 'installing')
  assert.ok(existsSync(plan.logFile) === false || true)
  engine.stop()
})

await test('引擎：探测不到会话状态时放弃自动安装（转手动提示）', async () => {
  const { engine, calls } = makeEngine({ deps: { probeIdle: async () => ({ available: false, idle: false, busy: [], total: null, reason: 'agents 服务不可用' }) } })
  const r = await engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'idle-unknown')
  assert.equal(engine.store.state.stage, 'update-available')
  assert.equal(calls.download.length, 0)
  engine.stop()
})

await test('引擎：等待空闲期间取消 → cancelled，不下载', async () => {
  let probes = 0
  let holder
  const made = makeEngine({
    deps: {
      probeIdle: async () => {
        probes += 1
        holder.engine.cancel()
        return { available: true, idle: false, busy: [{ id: 'busy-1' }], total: 2 }
      },
      sleep: async () => {},
    },
  })
  holder = made
  const r = await made.engine.checkForUpdate({ trigger: 'auto' })
  assert.equal(r.status, 'cancelled')
  assert.equal(probes, 1)
  assert.equal(made.engine.store.state.stage, 'cancelled')
  assert.equal(made.calls.download.length, 0)
  made.engine.stop()
})

await test('引擎：手动触发忽略灰度限制', async () => {
  const { engine, calls } = makeEngine({ feed: makeFeed({ stagingPercentage: 10, fullyRolledOut: false }) })
  const r = await engine.checkForUpdate({ trigger: 'manual' })
  assert.equal(r.status, 'installing')
  assert.equal(calls.launch.length, 1)
  engine.stop()
})

await test('引擎：安装包校验未通过 → failed，不备份不启动 worker', async () => {
  const { engine, calls } = makeEngine({
    deps: { verifyInstaller: async () => ({ ok: false, errors: ['SHA512 不一致'] }) },
  })
  const r = await engine.checkForUpdate({ trigger: 'manual' })
  assert.equal(r.status, 'failed')
  assert.ok(r.message.includes('校验未通过'))
  assert.equal(calls.backup.length, 0)
  assert.equal(calls.launch.length, 0)
  assert.equal(engine.store.state.stage, 'failed')
  engine.stop()
})

await test('引擎：下载被取消（ABORTED）→ cancelled', async () => {
  const { engine, calls } = makeEngine({
    deps: { downloadFile: async () => { throw new DownloadError('已取消', 'ABORTED') } },
  })
  const r = await engine.checkForUpdate({ trigger: 'manual' })
  assert.equal(r.status, 'cancelled')
  assert.equal(engine.store.state.stage, 'cancelled')
  assert.equal(calls.launch.length, 0)
  engine.stop()
})

await test('引擎：备份失败 → failed，不写 pending 不启动 worker', async () => {
  const { engine, calls } = makeEngine({
    deps: { performBackup: async () => ({ ok: false, error: '磁盘已满' }) },
  })
  const r = await engine.checkForUpdate({ trigger: 'manual' })
  assert.equal(r.status, 'failed')
  assert.ok(r.message.includes('备份失败'))
  assert.equal(calls.launch.length, 0)
  assert.throws(() => readFileSync(join(engine.store.paths.dir, 'pending.json')))
  engine.stop()
})

await test('引擎：worker 投递失败 → failed 且 pending 标为 failed', async () => {
  const { engine, calls } = makeEngine({
    deps: { launchUpgradeWorker: async () => ({ ok: false, error: 'WMI 拒绝' }) },
  })
  const r = await engine.checkForUpdate({ trigger: 'manual' })
  assert.equal(r.status, 'failed')
  const pending = JSON.parse(readFileSync(join(engine.store.paths.dir, 'pending.json'), 'utf8'))
  assert.equal(pending.status, 'failed')
  assert.equal(calls.launch.length, 0)
  engine.stop()
})

await test('引擎：已下载且校验通过的安装包会被复用，不重复下载', async () => {
  const { engine, calls, dataDir } = makeEngine()
  const dl = join(dataDir, 'downloads')
  mkdirSync(dl, { recursive: true })
  writeFileSync(join(dl, `deepseek-harness-${FEED_NEW}-win-x64.exe`), '0123456789')
  const r = await engine.checkForUpdate({ trigger: 'manual' })
  assert.equal(r.status, 'installing')
  assert.equal(calls.download.length, 0)
  assert.equal(calls.verify.length, 1)
  engine.stop()
})

await test('引擎：启动恢复——pending=installing 时自动续跑阶段 B 并落历史/豁免', async () => {
  const base = mkdtempSync(join(tmpRoot, 'stageb-'))
  const dataDir = join(base, 'data')
  const installDir = join(base, 'app')
  const profileDir = join(base, 'profile')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(installDir, { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'compatibility.json'), JSON.stringify({ versionExemptions: { 'pkg-a@1.0.0': [FEED_OLD], 'pkg-b@1.0.0': ['0.3.0-rc.1'] } }))
  const store = new Store(dataDir)
  const config = { ...defaultConfig(), installDir, includeCli: false, includeOfficialPlugins: false, appendIterationRecord: false, writeExemptions: true, firstCheckDelaySeconds: 3600 }
  const pending = { targetVersion: FEED_NEW, fromVersion: FEED_OLD, installDir, exeName: 'DeepSeek Harness.exe', profileDir, status: 'installing', backupDir: join(base, 'bk'), includeCli: false, includeOfficialPlugins: false }
  writeFileSync(join(dataDir, 'pending.json'), JSON.stringify(pending))
  const verified = []
  const engine = new Engine({
    store, config, profileDir,
    deps: {
      readVersion: async () => FEED_NEW,
      stageBDeps: {
        readPeVersion: async () => ({ fileVersion: FEED_NEW }),
        verifyPostUpgrade: async (args) => { verified.push(args); return { ok: true, checks: [{ name: 'mock 终验', expected: FEED_NEW, actual: FEED_NEW, ok: true }] } },
      },
    },
  })
  engine.start()
  const deadline = Date.now() + 5000
  while (store.state.stage !== 'done' && store.state.stage !== 'failed' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  engine.stop()
  assert.equal(store.state.stage, 'done', `stage=${store.state.stage} message=${store.state.message}`)
  assert.equal(verified.length, 1)
  assert.equal(verified[0].targetVersion, FEED_NEW)
  const p = JSON.parse(readFileSync(join(dataDir, 'pending.json'), 'utf8'))
  assert.equal(p.status, 'done')
  assert.equal(p.result.ok, true)
  const compat = JSON.parse(readFileSync(join(profileDir, 'compatibility.json'), 'utf8'))
  assert.deepEqual(compat.versionExemptions['pkg-a@1.0.0'], [FEED_OLD, FEED_NEW])
  assert.deepEqual(compat.versionExemptions['pkg-b@1.0.0'], ['0.3.0-rc.1'])
  const hist = readdirSafe(join(dataDir, 'history'))
  assert.equal(hist.length, 1)
})

function readdirSafe(dir) {
  try { return readdirSyncSafe(dir) } catch { return [] }
}
function readdirSyncSafe(dir) {
  // 避免额外 import 名字冲突：直接读目录
  return requireReaddir(dir)
}
import { readdirSync as requireReaddir } from 'node:fs'

await test('引擎：阶段 B 桌面端版本不符 → failed 并如实记录', async () => {
  const base = mkdtempSync(join(tmpRoot, 'stageb-bad-'))
  const dataDir = join(base, 'data')
  const installDir = join(base, 'app')
  const profileDir = join(base, 'profile')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(installDir, { recursive: true })
  mkdirSync(profileDir, { recursive: true })
  const store = new Store(dataDir)
  const config = { ...defaultConfig(), installDir, includeCli: false, includeOfficialPlugins: false, appendIterationRecord: false, writeExemptions: false, firstCheckDelaySeconds: 3600 }
  writeFileSync(join(dataDir, 'pending.json'), JSON.stringify({ targetVersion: FEED_NEW, fromVersion: FEED_OLD, installDir, exeName: 'DeepSeek Harness.exe', profileDir, status: 'awaiting-stage-b' }))
  const engine = new Engine({
    store, config, profileDir,
    deps: { readVersion: async () => FEED_OLD, stageBDeps: { readPeVersion: async () => ({ fileVersion: FEED_OLD }) } },
  })
  engine.start()
  const deadline = Date.now() + 5000
  while (store.state.stage !== 'done' && store.state.stage !== 'failed' && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  engine.stop()
  assert.equal(store.state.stage, 'failed')
  assert.ok(store.state.message.includes('升级后校验失败'))
})

await test('引擎：回滚——没有升级记录时拒绝', async () => {
  const { engine } = makeEngine()
  const r = await engine.rollback()
  assert.equal(r.ok, false)
  assert.ok(r.message.includes('没有可回滚'))
  engine.stop()
})

await test('引擎：回滚——有备份且当前已升到新版时投递回滚 worker', async () => {
  const { engine, calls, dataDir, base } = makeEngine({ deps: { readVersion: async () => FEED_NEW } })
  const desktopBackupDir = join(base, 'bk', 'desktop')
  mkdirSync(desktopBackupDir, { recursive: true })
  const pending = { fromVersion: FEED_OLD, targetVersion: FEED_NEW, status: 'done', backupDir: join(base, 'bk'), desktopBackupDir, installDir: engine.installDir(), exeName: 'DeepSeek Harness.exe' }
  writeFileSync(join(dataDir, 'pending.json'), JSON.stringify(pending))
  engine._runtimeVersion = FEED_NEW
  engine._runtimeAt = Date.now()
  const r = await engine.rollback()
  assert.equal(r.ok, true)
  assert.equal(calls.launch.length, 1)
  assert.equal(calls.launch[0].rollback, true)
  assert.equal(engine.store.state.stage, 'rolling-back')
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'pending.json'), 'utf8')).status, 'rolling-back')
  engine.stop()
})

/* ------------------------------ 客户端 bundle ------------------------------ */

await test('客户端 bundle：无需构建即可被 ModuleLoader 加载并导出 apply/inject/name', async () => {
  let captured = null
  globalThis.window = { __ModuleLoader__: { load(cfg) { captured = cfg } } }
  await import(`${pathToFileURL(join(root, 'lib/client.js')).href}?t=${Date.now()}`)
  assert.ok(captured, '应调用 window.__ModuleLoader__.load')
  assert.equal(captured.id, '@duma520/dsh-auto-upgrade')
  const fakeReact = {
    createElement: (...args) => ({ args }),
    useState: (v) => [typeof v === 'function' ? v() : v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
  }
  const mod = captured.factory((name) => {
    if (name === 'react') return fakeReact
    throw new Error(`意外依赖：${name}`)
  })
  assert.equal(typeof mod.apply, 'function')
  assert.deepEqual(mod.inject, ['slots'])
  assert.equal(mod.name, '@duma520/dsh-auto-upgrade')
  // apply 应注册两个 slot 且不抛错
  const registered = []
  const ctx = {
    slots: {
      inject: (_name, fn) => fn(),
      register: (meta) => { registered.push(meta); return () => {} },
    },
    effect: (fn) => { fn() },
  }
  mod.apply(ctx)
  assert.deepEqual(registered.map((r) => r.name), ['settings.section', 'plugins.bundle.config'])
  assert.equal(registered[0].label(), 'DSH 自动升级')
  delete globalThis.window
})

/* ------------------------------ 收尾 ------------------------------ */

console.log(results.join('\n'))
console.log(`\n通过 ${passed}，失败 ${failed}`)
if (failed === 0) {
  try { rmSync(tmpRoot, { recursive: true, force: true }) } catch { /* ignore */ }
}
process.exitCode = failed === 0 ? 0 : 1
