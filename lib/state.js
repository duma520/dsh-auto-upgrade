/**
 * dsh-auto-upgrade — 运行状态存储。
 *
 * 状态（阶段 / 进度 / 最近检查 / 最近结果 / 日志环形缓冲）持久化到
 * ~/.dsh/dsh-auto-upgrade/state.json，界面的轮询直接读内存里的这份状态；
 * 日志同时逐行追加到 logs/auto-upgrade-YYYYMMDD.log 便于事后排错。
 *
 * 为什么把日志尾部也放进 state：DSH 重启期间界面会断开，重启后用户回到页面
 * 应该还能看到「升级前那几步做到哪了」，而不是一个空的日志框。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { STAGES, paths } from './constants.js'
import { clockNow } from './util.js'

const MAX_LOG_LINES = 200

export function defaultState() {
  return {
    revision: 0,
    stage: 'idle',
    percent: 0,
    indeterminate: false,
    message: '尚未检查更新',
    updatedAt: null,
    check: { running: false, lastAt: null, lastOk: null, error: null, currentVersion: null },
    latest: null,
    pending: null,
    lastResult: null,
    cancelRequested: false,
    startedAt: null,
    logs: [],
  }
}

function mergeState(base, raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
  const out = { ...base }
  for (const key of Object.keys(base)) {
    if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== undefined && raw[key] !== null) out[key] = raw[key]
  }
  if (!Object.prototype.hasOwnProperty.call(STAGES, out.stage)) out.stage = 'idle'
  if (!Array.isArray(out.logs)) out.logs = []
  if (typeof out.check !== 'object' || out.check === null) out.check = base.check
  out.check = { ...base.check, ...out.check, running: false }
  return out
}

export class Store {
  constructor(dir) {
    this.paths = paths(dir)
    this.state = defaultState()
    this.logFile = join(this.paths.logsDir, 'auto-upgrade.log')
    this.load()
  }

  load() {
    try {
      if (existsSync(this.paths.state)) {
        this.state = mergeState(defaultState(), JSON.parse(readFileSync(this.paths.state, 'utf8')))
      }
    } catch {
      this.state = defaultState()
    }
    return this.state
  }

  save() {
    try {
      mkdirSync(this.paths.dir, { recursive: true })
      this.state.revision = Number(this.state.revision) + 1
      this.state.updatedAt = new Date().toISOString()
      const tmp = `${this.paths.state}.tmp-${process.pid}`
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8')
      renameSync(tmp, this.paths.state)
    } catch {
      // 状态写盘失败不应把升级流程打断；界面仍能从内存读到
    }
  }

  patch(partial) {
    Object.assign(this.state, partial)
    this.save()
  }

  /** 设置阶段；percent 缺省取 STAGES 的定义值。 */
  setStage(stage, extra = {}) {
    const def = STAGES[stage] ?? { label: stage, percent: this.state.percent ?? 0 }
    this.state.stage = stage
    this.state.percent = extra.percent !== undefined ? extra.percent : def.percent
    this.state.indeterminate = extra.indeterminate === true
    this.state.message = extra.message !== undefined ? String(extra.message) : def.label
    this.save()
  }

  /** 只更新进度百分比/消息，不改变阶段。 */
  progress(percent, message, indeterminate = false) {
    this.state.percent = Math.max(0, Math.min(100, Math.round(percent)))
    this.state.indeterminate = indeterminate === true
    if (message !== undefined) this.state.message = String(message)
    this.save()
  }

  /** 追加一行日志（内存环形缓冲 + 磁盘文件）。 */
  log(line) {
    const text = `[${clockNow()}] ${String(line).replace(/\r?\n/g, ' ')}`
    this.state.logs.push(text)
    if (this.state.logs.length > MAX_LOG_LINES) this.state.logs.splice(0, this.state.logs.length - MAX_LOG_LINES)
    try {
      mkdirSync(this.paths.logsDir, { recursive: true })
      appendFileSync(this.logFile, `[${new Date().toISOString()}] ${String(line)}\n`, 'utf8')
    } catch {
      // ignore
    }
    this.save()
  }

  /** 给界面的快照（去掉内部无关字段）。 */
  snapshot() {
    return JSON.parse(JSON.stringify({
      stage: this.state.stage,
      percent: this.state.percent,
      indeterminate: this.state.indeterminate,
      message: this.state.message,
      updatedAt: this.state.updatedAt,
      check: this.state.check,
      latest: this.state.latest,
      pending: this.state.pending,
      lastResult: this.state.lastResult,
      cancelRequested: this.state.cancelRequested,
      startedAt: this.state.startedAt,
      logs: this.state.logs,
    }))
  }
}
