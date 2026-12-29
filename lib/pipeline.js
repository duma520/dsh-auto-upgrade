/**
 * dsh-auto-upgrade — 升级引擎（阶段机）。
 *
 * 同一份代码在两个时刻跑：
 *   · 旧版本 App 里：检查 feed → 下载 → 校验 → 备份 → 写 pending.json → WMI 启动安装 worker；
 *   · 新版本 App 启动后：start() 看到 pending.json 且桌面端已是目标版本 → 续跑阶段 B（见 stageb.js）。
 * 引擎不碰任何 UI；HTTP 路由与界面只读写 Store 的状态与这里暴露的方法。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ACTIVE_STAGES, PLUGIN_ID, PLUGIN_VERSION, paths } from './constants.js'
import { applyConfigPatch, saveConfig } from './config.js'
import { fetchFeed as realFetchFeed, isFullyRolledOut } from './feed.js'
import { compareVersions } from './semver.js'
import { downloadFile, cleanupOldDownloads, DownloadError } from './download.js'
import { verifyInstaller as realVerifyInstaller, readPeVersion, readDesktopAsarVersions } from './verify.js'
import { performBackup as realPerformBackup } from './backup.js'
import { launchUpgradeWorker as realLaunchUpgradeWorker, launchRollbackWorker as realLaunchRollbackWorker } from './worker.js'
import { runStageB } from './stageb.js'
import { sleep as realSleep } from './util.js'

function readJsonFile(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

export class Engine {
  /**
   * @param {object} params
   * @param {import('./state.js').Store} params.store
   * @param {object} params.config
   * @param {string} params.profileDir
   * @param {object} [params.deps] 测试注入：fetchFeed / readVersion / verifyInstaller / performBackup / launchUpgradeWorker / launchRollbackWorker / probeIdle / sleep
   */
  constructor({ store, config, profileDir, deps = {} }) {
    this.store = store
    this.config = config
    this.profileDir = profileDir
    this.deps = deps
    this.started = false
    this._timer = null
    this._tickTimer = null
    this._running = false
    this._abort = null
    this._op = null
    this._runtimeVersion = null
    this._runtimeAt = 0
    this._idleCache = null
  }

  /* ---------------- 基础设施 ---------------- */

  paths() {
    return paths(this.store.paths.dir)
  }

  installDir() {
    return this.config.installDir
  }

  exePath() {
    return join(this.installDir(), 'DeepSeek Harness.exe')
  }

  asarPath() {
    return join(this.installDir(), 'resources', 'app.asar')
  }

  log(line) {
    this.store.log(line)
  }

  /** 读取当前安装的桌面端版本（带 5 秒缓存）。 */
  async currentVersion(force = false) {
    const now = Date.now()
    if (!force && this._runtimeVersion && now - this._runtimeAt < 5000) return this._runtimeVersion
    const impl = this.deps.readVersion
    let v = null
    try {
      if (impl) v = await impl(this.exePath())
      else {
        const r = await readPeVersion(this.exePath(), this.deps.runCommandImpl)
        v = r.fileVersion
      }
    } catch {
      v = null
    }
    if (typeof v === 'string' && v.trim() !== '') {
      this._runtimeVersion = v.trim()
      this._runtimeAt = now
      if (this.store.state.check.currentVersion !== this._runtimeVersion) {
        this.store.state.check.currentVersion = this._runtimeVersion
        this.store.save()
      }
    }
    return this._runtimeVersion
  }

  /** 会话状态快照（最近一次探测结果，可能为 null）。 */
  idleSnapshot() {
    return this._idleCache
  }

  async probeIdle() {
    let snap
    if (this.deps.probeIdle) snap = await this.deps.probeIdle()
    else if (this._probeImpl) snap = await this._probeImpl()
    else snap = { available: false, idle: false, busy: [], total: null, reason: '未接入会话探测' }
    this._idleCache = { ...snap, at: new Date().toISOString() }
    return snap
  }

  setProbe(fn) {
    this._probeImpl = fn
  }

  /** 给界面/HTTP 的信息包。 */
  info() {
    const s = this.store.snapshot()
    return {
      plugin: PLUGIN_ID,
      version: PLUGIN_VERSION,
      stage: s.stage,
      percent: s.percent,
      indeterminate: s.indeterminate,
      message: s.message,
      updatedAt: s.updatedAt,
      currentVersion: this._runtimeVersion ?? s.check.currentVersion,
      latest: s.latest,
      pending: s.pending,
      lastResult: s.lastResult,
      cancelRequested: s.cancelRequested,
      startedAt: s.startedAt,
      check: s.check,
      logs: s.logs,
      config: this.config,
      idle: this._idleCache,
      paths: { dataDir: this.store.paths.dir, installDir: this.installDir(), profileDir: this.profileDir },
    }
  }

  /* ---------------- 配置 ---------------- */

  updateConfig(patch) {
    const res = applyConfigPatch(this.config, patch)
    if (!res.ok && res.config === this.config) return res
    // 即便个别字段非法，也把合法字段落盘（errors 会带回给调用方）。
    this.config = res.config
    saveConfig(this.config, this.paths().config)
    this.log(`配置已更新并实时保存：${Object.keys(patch).join(', ') || '（无字段）'}`)
    this._schedule()
    return res
  }

  /* ---------------- 生命周期 ---------------- */

  start() {
    if (this.started) return
    this.started = true
    this._recoverOnStartup()
    this._schedule()
    this.currentVersion(true).catch(() => {})
  }

  stop() {
    this.started = false
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null }
    this.cancel()
  }

  _schedule() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null }
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null }
    if (!this.started || !this.config.enabled) return
    const firstMs = Math.max(5, Number(this.config.firstCheckDelaySeconds) || 25) * 1000
    this._timer = setTimeout(() => {
      this._timer = null
      this.checkForUpdate({ trigger: 'auto' }).catch((e) => this.log(`定时检查异常：${String(e?.message ?? e)}`))
    }, firstMs)
    const intervalMs = Math.max(0.5, Number(this.config.checkIntervalHours) || 6) * 3600 * 1000
    this._tickTimer = setInterval(() => {
      this.checkForUpdate({ trigger: 'auto' }).catch((e) => this.log(`周期检查异常：${String(e?.message ?? e)}`))
    }, intervalMs)
    if (typeof this._timer.unref === 'function') this._timer.unref()
    if (typeof this._tickTimer.unref === 'function') this._tickTimer.unref()
  }

  /** 消费上次留下的中间状态与 pending.json。 */
  _recoverOnStartup() {
    const s = this.store.state
    const pending = readJsonFile(this.paths().pending)
    if (pending && typeof pending === 'object') {
      this.store.state.pending = pending
      const status = String(pending.status || '')
      if (status === 'installing' || status === 'awaiting-stage-b' || status === 'post-upgrade') {
        // 新版本启动：续跑阶段 B。
        this._runStageB(pending).catch((e) => this.log(`阶段 B 异常：${String(e?.message ?? e)}`))
        return
      }
      if (status === 'rolling-back') {
        // 回滚 worker 已重启应用：核对版本是否回到 fromVersion。
        const verify = async () => {
          const cur = await this.currentVersion(true)
          if (cur && pending.fromVersion && cur === pending.fromVersion) {
            pending.status = 'rolled-back'
            pending.rolledBackAt = new Date().toISOString()
            try { writeJsonAtomic(this.paths().pending, pending) } catch { /* ignore */ }
            this.store.patch({ pending, stage: 'idle', percent: 0, message: `已回滚到 ${cur}`, lastResult: { ok: false, rolledBack: true, fromVersion: pending.targetVersion, toVersion: cur, at: pending.rolledBackAt } })
            this.log(`回滚完成：当前版本 ${cur}`)
          } else if (cur && pending.fromVersion && cur !== pending.fromVersion) {
            this.log(`回滚状态检查：当前版本 ${cur}，期望 ${pending.fromVersion}（继续等待或需人工处理）`)
          }
        }
        verify().catch(() => {})
        return
      }
      if (status === 'failed') {
        this.store.state.lastResult = this.store.state.lastResult ?? { ok: false, error: pending.error ?? '上次安装失败', at: pending.failedAt ?? null }
      }
    }
    // 上次流程在旧进程里中途中断（没有 pending）：复位到可操作状态。
    if (['checking', 'waiting-idle', 'downloading', 'verifying', 'backing-up'].includes(s.stage)) {
      this.store.patch({ stage: 'idle', percent: 0, indeterminate: false, message: '上次升级流程被中断（应用已重启）', cancelRequested: false })
      this.log('检测到上次升级流程在旧进程里中断，已复位为空闲状态')
    }
    if (s.stage === 'installing' && !pending) {
      this.store.patch({ stage: 'idle', percent: 0, message: '上次安装未留下 pending 记录，已复位', cancelRequested: false })
    }
  }

  /* ---------------- 检查更新 ---------------- */

  async _fetchFeed() {
    if (this.deps.fetchFeed) {
      const r = await this.deps.fetchFeed(this.config.feedUrl)
      // 测试注入的约定返回 { feed, text }；也容忍直接返回 feed 对象。
      if (r && r.feed) return r
      if (r && typeof r === 'object') return { feed: r, text: r.rawText ?? '' }
      throw new Error('fetchFeed 返回值无效')
    }
    const feed = await realFetchFeed(this.config.feedUrl)
    return { feed, text: feed.rawText ?? '' }
  }

  async _readCurrent() {
    if (this.deps.readVersion) return this.currentVersion()
    const r = await readPeVersion(this.exePath(), this.deps.runCommandImpl)
    this._runtimeVersion = r.fileVersion ?? this._runtimeVersion
    this._runtimeAt = Date.now()
    if (r.fileVersion) this.store.state.check.currentVersion = r.fileVersion
    return this._runtimeVersion
  }

  /**
   * 检查更新。trigger: 'auto' | 'manual'。
   * 返回 { status, currentVersion?, latestVersion?, message? }；status ∈
   *   busy | up-to-date | available | staged | waiting | idle-unknown | installing | failed | cancelled | downloaded
   */
  async checkForUpdate({ trigger = 'auto' } = {}) {
    if (this._running || ACTIVE_STAGES.has(this.store.state.stage)) {
      return { status: 'busy', message: '已有升级流程在进行中' }
    }
    this._running = true
    this._op = 'check'
    try {
      this.store.state.check.running = true
      this.store.state.check.error = null
      this.store.setStage('checking', { message: `正在检查更新（${trigger === 'auto' ? '自动' : '手动'}）…` })
      this.log(`开始检查更新：trigger=${trigger}，feed=${this.config.feedUrl}`)
      this.store.state.check.lastAt = new Date().toISOString()

      let feed, text
      try {
        const r = await this._fetchFeed()
        feed = r.feed
        text = r.text
      } catch (e) {
        const msg = `检查更新失败：${String(e?.message ?? e)}`
        this.store.state.check.lastOk = false
        this.store.state.check.error = msg
        this.store.state.check.running = false
        this.store.patch({ stage: 'failed', percent: 0, indeterminate: false, message: msg })
        this.log(msg)
        return { status: 'failed', message: msg }
      }
      const current = await this._readCurrent()
      if (!current) {
        const msg = '无法读取当前桌面端版本（安装目录或主程序不存在）'
        this.store.state.check.lastOk = false
        this.store.state.check.error = msg
        this.store.state.check.running = false
        this.store.patch({ stage: 'failed', percent: 0, message: msg })
        this.log(msg)
        return { status: 'failed', message: msg }
      }
      this.store.state.check.currentVersion = current
      const fullyRolledOut = typeof feed.fullyRolledOut === 'boolean' ? feed.fullyRolledOut : isFullyRolledOut(feed)
      const latest = {
        version: feed.version,
        size: feed.size ?? null,
        sha512: feed.sha512 ?? null,
        url: feed.url,
        releaseDate: feed.releaseDate ?? null,
        stagingPercentage: feed.stagingPercentage ?? null,
        fullyRolledOut,
        fetchedAt: new Date().toISOString(),
      }
      this.store.state.latest = latest
      const cmp = compareVersions(feed.version, current)
      this.log(`当前版本 ${current}，feed 最新版本 ${feed.version}（${cmp > 0 ? '有新版本' : cmp === 0 ? '已是最新' : '当前版本比 feed 更新'}；stagingPercentage=${feed.stagingPercentage ?? '无'}，全量=${latest.fullyRolledOut}）`)

      if (cmp <= 0) {
        this.store.state.check.lastOk = true
        this.store.state.check.running = false
        this.store.setStage('up-to-date', { message: `已是最新版本（${current}）` })
        this.log('没有可用更新')
        return { status: 'up-to-date', currentVersion: current, latestVersion: feed.version }
      }

      // 有新版本。
      if (trigger === 'auto') {
        if (!latest.fullyRolledOut) {
          this.store.state.check.lastOk = true
          this.store.state.check.running = false
          const pct = latest.stagingPercentage === null ? '未提供灰度比例' : `stagingPercentage=${latest.stagingPercentage}%`
          this.store.setStage('update-available-staged', { message: `发现新版本 ${feed.version}（${pct}，尚未全量），按策略不自动升级` })
          this.log(`新版本 ${feed.version} 处于灰度中（${pct}），自动流程不安装；可手动点击“立即升级”`)
          return { status: 'staged', currentVersion: current, latestVersion: feed.version, stagingPercentage: latest.stagingPercentage }
        }
        if (!this.config.autoInstall) {
          this.store.state.check.lastOk = true
          this.store.state.check.running = false
          this.store.setStage('update-available', { message: `发现新版本 ${feed.version}（自动安装已在设置中关闭）` })
          return { status: 'available', currentVersion: current, latestVersion: feed.version }
        }
        // 自动安装前确认会话空闲。
        if (this.config.autoInstallWaitIdle) {
          this.store.state.check.lastOk = true
          this.store.state.check.running = false
          const verdict = await this._waitForIdle(feed.version)
          if (verdict !== 'idle') {
            return { status: verdict, currentVersion: current, latestVersion: feed.version }
          }
        }
      } else {
        // 手动触发：灰度与空闲不阻止，但记录提示。
        this.log('手动升级：忽略灰度比例限制；如仍有会话在运行，将在安装时随应用一起停止')
      }

      this.store.state.check.lastOk = true
      this.store.state.check.running = false
      return await this._installFlow({ feed, text, current, trigger })
    } catch (e) {
      const msg = `检查更新异常：${String(e?.message ?? e)}`
      this.store.state.check.running = false
      this.store.state.check.lastOk = false
      this.store.state.check.error = msg
      this.store.patch({ stage: 'failed', percent: 0, indeterminate: false, message: msg })
      this.log(msg)
      return { status: 'failed', message: msg }
    } finally {
      this._running = false
      this._op = null
    }
  }

  /**
   * 自动安装前等所有会话空闲。返回 'idle' | 'idle-unknown' | 'timeout' | 'cancelled'。
   * 探测不到 agents 服务（idle-unknown）或超时（timeout）时转为手动，不自动重启。
   */
  async _waitForIdle(targetVersion) {
    const sleep = this.deps.sleep ?? realSleep
    const deadline = Date.now() + Math.max(1, Number(this.config.maxIdleWaitMinutes) || 30) * 60 * 1000
    const pollMs = Math.max(3, Number(this.config.idlePollSeconds) || 10) * 1000
    this.store.state.cancelRequested = false
    this.store.setStage('waiting-idle', { message: `发现全量新版本 ${targetVersion}，等待运行中的会话结束…` })
    this.log(`等待会话空闲（最长 ${this.config.maxIdleWaitMinutes} 分钟，每 ${this.config.idlePollSeconds} 秒探测一次）`)
    for (;;) {
      if (this.store.state.cancelRequested) {
        this.store.patch({ stage: 'cancelled', percent: 0, indeterminate: false, message: '已取消自动升级（等待空闲阶段）', cancelRequested: false })
        this.log('用户取消了自动升级（尚未开始下载）')
        return 'cancelled'
      }
      const snap = await this.probeIdle()
      if (!snap.available) {
        const msg = `无法探测会话状态（${snap.reason ?? 'agents 服务不可用'}），已跳过自动安装，可手动点击“立即升级”`
        this.store.setStage('update-available', { message: msg })
        this.log(msg)
        return 'idle-unknown'
      }
      if (snap.idle) {
        this.log(`会话已全部空闲（共 ${snap.total ?? 0} 个会话），继续自动升级`)
        return 'idle'
      }
      const names = (snap.busy || []).map((b) => b.id).filter(Boolean).slice(0, 5).join(', ')
      this.store.progress(2, `有 ${(snap.busy || []).length} 个会话正在运行${names ? `（${names}）` : ''}，等待其结束…`, true)
      if (Date.now() >= deadline) {
        const msg = `等待会话空闲超时（${this.config.maxIdleWaitMinutes} 分钟），已放弃本轮自动安装；下次定时检查会重试，也可手动升级`
        this.store.setStage('update-available', { message: msg })
        this.log(msg)
        return 'timeout'
      }
      try { await sleep(Math.min(pollMs, Math.max(500, deadline - Date.now()))) } catch { /* ignore */ }
    }
  }

  /* ---------------- 安装流程（阶段 A） ---------------- */

  async _installFlow({ feed, text, current, trigger }) {
    const abort = new AbortController()
    this._abort = abort
    this._op = 'install'
    this.store.state.cancelRequested = false
    this.store.state.startedAt = new Date().toISOString()
    const p = this.paths()
    const target = feed.version
    const from = current

    const setFailed = (message, extra = {}) => {
      this.store.patch({ stage: 'failed', percent: 0, indeterminate: false, message, cancelRequested: false, ...extra })
      this.store.state.lastResult = { ok: false, error: message, fromVersion: from, targetVersion: target, at: new Date().toISOString(), ...extra }
      this.store.save()
      this.log(message)
      return { status: 'failed', message }
    }

    try {
      // 1) 下载（可取消）。若已有同大小文件，先校验，通过则复用。
      const fileName = (() => {
        try { return decodeURIComponent(new URL(feed.url).pathname.split('/').pop() || '') || `deepseek-harness-${target}-win-x64.exe` } catch { return `deepseek-harness-${target}-win-x64.exe` }
      })()
      const installerPath = join(p.downloadsDir, fileName)
      const verifyDeps = { signerMustContain: this.config.signerMustContain }
      let verifyResult = null

      const verifyExisting = async () => {
        if (!existsSync(installerPath)) return null
        try {
          if (Number(feed.size) > 0 && statSync(installerPath).size !== Number(feed.size)) return null
        } catch { return null }
        this.store.setStage('verifying', { message: '发现已下载的安装包，正在校验…' })
        this.log(`发现已存在的安装包 ${installerPath}，先校验是否可复用`)
        const run = this.deps.verifyInstaller ?? ((file, f, o) => realVerifyInstaller(file, f, o))
        return await run(installerPath, feed, verifyDeps)
      }

      let needDownload = true
      const existing = await verifyExisting()
      if (existing && existing.ok) {
        verifyResult = existing
        needDownload = false
        this.log('已有安装包校验通过，跳过下载')
      }
      if (needDownload) {
        this.store.setStage('downloading', { message: `正在下载 ${target}…`, indeterminate: true })
        this.log(`开始下载：${feed.url} → ${installerPath}（期望大小 ${feed.size ?? '未知'} 字节）`)
        const onDownloadProgress = (received, total) => {
          const known = total !== null && total !== undefined && total > 0
          const pct = known ? 5 + Math.floor((received / total) * 45) : 5
          const mb = (received / 1048576).toFixed(1)
          const msg = known ? `正在下载 ${target}：${mb} / ${(total / 1048576).toFixed(1)} MB` : `正在下载 ${target}：已接收 ${mb} MB`
          this.store.progress(pct, msg, !known)
        }
        try {
          if (this.deps.downloadFile) {
            await this.deps.downloadFile(feed.url, installerPath, { onProgress: onDownloadProgress, signal: abort.signal })
          } else {
            await downloadFile(feed.url, installerPath, { onProgress: onDownloadProgress, signal: abort.signal })
          }
        } catch (e) {
          if (e instanceof DownloadError && (e.code === 'ABORTED' || this.store.state.cancelRequested)) {
            this.store.patch({ stage: 'cancelled', percent: 0, indeterminate: false, message: '已取消下载', cancelRequested: false })
            this.log('用户取消了下载')
            return { status: 'cancelled' }
          }
          return setFailed(`下载失败：${String(e?.message ?? e)}`)
        }
        this.log(`下载完成：${installerPath}（${(statSync(installerPath).size / 1048576).toFixed(1)} MB）`)
        if (abort.signal.aborted || this.store.state.cancelRequested) {
          this.store.patch({ stage: 'cancelled', percent: 0, indeterminate: false, message: '已取消升级', cancelRequested: false })
          return { status: 'cancelled' }
        }
        // 2) 校验：大小 / SHA512 / Authenticode。
        this.store.setStage('verifying', { message: '正在校验安装包（大小 / SHA512 / 数字签名）…' })
        const run = this.deps.verifyInstaller ?? ((file, f, o) => realVerifyInstaller(file, f, o))
        try {
          verifyResult = await run(installerPath, feed, verifyDeps)
        } catch (e) {
          return setFailed(`校验安装包异常：${String(e?.message ?? e)}`)
        }
      }
      if (!verifyResult || !verifyResult.ok) {
        const errs = verifyResult?.errors?.join('；') || '未知原因'
        return setFailed(`安装包校验未通过：${errs}`)
      }
      const sig = verifyResult.signature
      this.log(`校验通过：size=${verifyResult.size}，sha512=${String(verifyResult.sha512).slice(0, 24)}…，签名.Status=${sig?.status}，签名主体=${sig?.subject ?? '无'}`)

      if (this.store.state.cancelRequested) {
        this.store.patch({ stage: 'cancelled', percent: 0, indeterminate: false, message: '已取消升级', cancelRequested: false })
        return { status: 'cancelled' }
      }

      // 3) 备份。
      this.store.setStage('backing-up', { message: '正在备份桌面端与 profile 快照…' })
      const makeBackup = this.deps.performBackup ?? realPerformBackup
      const backup = await makeBackup({
        installDir: this.installDir(),
        profileDir: this.profileDir,
        backupRoot: this.config.backupRoot,
        fromVersion: from,
        targetVersion: target,
        feedText: text ?? '',
        installer: { path: installerPath, fileName, size: verifyResult.size, sha512: verifyResult.sha512, signature: sig },
        feed,
        exeName: 'DeepSeek Harness.exe',
        onLog: (l) => this.log(l),
        onProgress: (pct, msg) => this.store.progress(pct, msg),
      }, this.deps.runCommandImpl)
      if (!backup || !backup.ok) {
        return setFailed(`升级前备份失败，已中止安装：${backup?.error ?? '未知原因'}`)
      }

      // 4) 写 pending.json。
      const pending = {
        id: `${target}-${Date.now()}`,
        createdAt: new Date().toISOString(),
        fromVersion: from,
        targetVersion: target,
        trigger,
        status: 'installing',
        installerPath,
        installerFileName: fileName,
        installerSha512: verifyResult.sha512,
        installerSize: verifyResult.size,
        backupDir: backup.backupDir,
        desktopBackupDir: backup.desktopBackupDir,
        installDir: this.installDir(),
        exeName: 'DeepSeek Harness.exe',
        profileDir: this.profileDir,
        includeCli: this.config.includeCli,
        includeOfficialPlugins: this.config.includeOfficialPlugins,
      }
      writeJsonAtomic(p.pending, pending)
      this.store.state.pending = pending

      // 5) 清理旧安装包（保留最近 N 个）。
      try {
        const removed = cleanupOldDownloads(p.downloadsDir, this.config.keepDownloads)
        if (removed.length) this.log(`清理旧安装包：${removed.join(', ')}`)
      } catch { /* ignore */ }

      // 6) 通过 WMI 启动安装 worker。
      const plan = {
        createdAt: pending.createdAt,
        backupDir: backup.backupDir,
        logFile: join(backup.backupDir, 'worker.log'),
        fromVersion: from,
        targetVersion: target,
        installerPath,
        installerSha512: verifyResult.sha512,
        installerSize: verifyResult.size,
        installDir: this.installDir(),
        exeName: 'DeepSeek Harness.exe',
        exePath: this.exePath(),
        backupDesktopDir: backup.desktopBackupDir,
        profileDir: this.profileDir,
        dataDir: p.dir,
        waitBeforeStopSec: 15,
        gracefulWaitSec: 25,
      }
      this.store.patch({ pending, stage: 'installing', percent: 75, indeterminate: false, message: `安装程序已启动，DSH 将自动重启并升级到 ${target}（约 1–3 分钟）`, cancelRequested: false })
      this.log(`正在通过 WMI 启动安装 worker（备份目录 ${backup.backupDir}）`)
      const launch = this.deps.launchUpgradeWorker ?? realLaunchUpgradeWorker
      let launched
      try {
        launched = await launch(plan, p.dir, this.deps.runCommandImpl)
      } catch (e) {
        launched = { ok: false, error: String(e?.message ?? e) }
      }
      if (!launched.ok) {
        pending.status = 'failed'
        pending.error = launched.error ?? '启动安装 worker 失败'
        pending.failedAt = new Date().toISOString()
        try { writeJsonAtomic(p.pending, pending) } catch { /* ignore */ }
        return setFailed(`启动安装程序失败：${launched.error ?? '未知原因'}`)
      }
      this.log(`安装 worker 已启动（WMI PID ${launched.pid}）。DSH 将在约 15 秒后关闭，安装完成后自动重新启动；阶段 B 会自动续跑。`)
      this.store.state.lastResult = { ok: true, phase: 'installing', fromVersion: from, targetVersion: target, backupDir: backup.backupDir, at: new Date().toISOString() }
      this.store.save()
      return { status: 'installing', pid: launched.pid, targetVersion: target, backupDir: backup.backupDir }
    } catch (e) {
      const msg = `升级流程异常：${String(e?.message ?? e)}`
      return setFailed(msg)
    } finally {
      this._abort = null
      this._op = null
    }
  }

  /* ---------------- 阶段 B ---------------- */

  async _runStageB(pending) {
    if (this._stageBRunning) return
    this._stageBRunning = true
    try {
      this.store.state.pending = pending
      // 如果上一进程留下 awaiting-stage-b，这里直接续跑。
      try {
        const res = await runStageB({ pending, config: this.config, store: this.store, profileDir: this.profileDir, runCommandImpl: this.deps.runCommandImpl, deps: this.deps.stageBDeps ?? {} })
        pending.status = res.ok ? 'done' : 'failed'
        if (!res.ok) pending.error = res.errors.join('；')
        pending.completedAt = res.completedAt
        pending.result = { ok: res.ok, errors: res.errors, checks: res.checks, historyFile: res.historyFile ?? null }
        try { writeJsonAtomic(this.paths().pending, pending) } catch { /* ignore */ }
        this.store.state.pending = pending
        this.store.state.lastResult = { ok: res.ok, phase: 'stage-b', fromVersion: pending.fromVersion ?? null, targetVersion: pending.targetVersion, errors: res.errors, checks: res.checks, at: res.completedAt }
        this.store.save()
        // 终态放到 pending.json 写完以后再落：外部看到 done 时 pending 一定已是 done。
        if (res.ok) this.store.setStage('done', { message: res.doneMessage ?? `已升级到 ${pending.targetVersion}` })
        // 提前失败的路径（如桌面端版本不符）已由 stageb 写入更具体的 failed 文案，这里不覆盖。
        else if (res.failMessage) this.store.setStage('failed', { message: res.failMessage })
      } catch (e) {
        const msg = `阶段 B 异常：${String(e?.message ?? e)}`
        pending.status = 'failed'
        pending.error = msg
        pending.failedAt = new Date().toISOString()
        try { writeJsonAtomic(this.paths().pending, pending) } catch { /* ignore */ }
        this.store.setStage('failed', { message: msg })
        this.store.state.lastResult = { ok: false, phase: 'stage-b', error: msg, at: pending.failedAt }
        this.store.save()
        this.log(msg)
      }
    } finally {
      this._stageBRunning = false
    }
  }

  /* ---------------- 取消 / 回滚 ---------------- */

  cancel() {
    const stage = this.store.state.stage
    if (['waiting-idle', 'downloading', 'verifying', 'backing-up'].includes(stage)) {
      this.store.state.cancelRequested = true
      this.store.save()
      try { this._abort?.abort() } catch { /* ignore */ }
      this.log(`收到取消请求（阶段 ${stage}）`)
      return { ok: true, message: '已请求取消' }
    }
    if (stage === 'installing') return { ok: false, message: '安装程序已启动，无法取消' }
    return { ok: false, message: `当前阶段（${stage}）没有可取消的操作` }
  }

  /** 手动回滚到最近一次升级前的完整备份（会重启应用）。 */
  async rollback() {
    if (this._running || ACTIVE_STAGES.has(this.store.state.stage)) return { ok: false, message: '有升级流程在进行中，暂不能回滚' }
    const p = readJsonFile(this.paths().pending)
    if (!p || !p.backupDir || !p.desktopBackupDir) return { ok: false, message: '没有可回滚的升级记录' }
    if (p.status !== 'done' && p.status !== 'failed') return { ok: false, message: `当前 pending 状态（${p.status}）不支持回滚` }
    if (!existsSync(p.desktopBackupDir)) return { ok: false, message: `备份目录不存在：${p.desktopBackupDir}` }
    const cur = await this.currentVersion(true)
    if (cur === p.fromVersion) return { ok: false, message: `当前已是升级前版本 ${cur}，无需回滚` }
    p.status = 'rolling-back'
    p.rollbackRequestedAt = new Date().toISOString()
    try { writeJsonAtomic(this.paths().pending, p) } catch { /* ignore */ }
    const plan = {
      backupDesktopDir: p.desktopBackupDir,
      installDir: p.installDir,
      exeName: p.exeName || 'DeepSeek Harness.exe',
      exePath: join(p.installDir, p.exeName || 'DeepSeek Harness.exe'),
      fromVersion: p.fromVersion,
      targetVersion: p.targetVersion,
      logFile: join(p.backupDir, 'rollback.log'),
      markerFile: join(this.paths().dir, 'rollback-result.json'),
      waitBeforeStopSec: 8,
    }
    const launch = this.deps.launchRollbackWorker ?? realLaunchRollbackWorker
    const r = await launch(plan, this.paths().dir, this.deps.runCommandImpl)
    if (!r.ok) {
      p.status = 'done'
      try { writeJsonAtomic(this.paths().pending, p) } catch { /* ignore */ }
      return { ok: false, message: `启动回滚失败：${r.error ?? '未知原因'}` }
    }
    this.store.patch({ pending: p, stage: 'rolling-back', percent: 30, indeterminate: false, message: `正在回滚到 ${p.fromVersion}，DSH 将自动重启…` })
    this.log(`已启动回滚 worker（WMI PID ${r.pid}）：${p.targetVersion} → ${p.fromVersion}`)
    return { ok: true, message: '已启动回滚，DSH 将自动重启', pid: r.pid }
  }
}
