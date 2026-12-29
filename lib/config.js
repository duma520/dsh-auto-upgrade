/**
 * dsh-auto-upgrade — 配置读写（实时自动保存，无需保存按钮）。
 *
 * 配置文件位于 ~/.dsh/dsh-auto-upgrade/config.json；首次 apply 时由默认值 + 补丁 config 落盘。
 * 读取时逐键合并默认值：手改配置漏字段不会让后续逻辑拿到 undefined。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DEFAULT_FEED_URL, paths } from './constants.js'

export function defaultConfig() {
  return {
    // 启动后自动检查 + 定时检查。
    enabled: true,
    // 发现新版自动安装并重启（默认开）。关闭 = 手动确认后安装。
    autoInstall: true,
    // 同步升级全局 CLI（npm install -g @deepseek-ai/dsh@<版本>）。
    includeCli: true,
    // 同步升级 profile 里的官方插件（@deepseek-ai/*）。
    includeOfficialPlugins: true,
    // 自动安装只在 feed 全量（stagingPercentage >= 100 或无该字段）时触发；这是硬规则，不提供关闭项。
    // 定时检查间隔（小时）。允许 0.5 ~ 168。
    checkIntervalHours: 6,
    // 插件加载后延迟多少秒做第一次检查（给启动让路）。
    firstCheckDelaySeconds: 25,
    // 自动安装前等待所有会话空闲（不打断正在进行的回合）。
    autoInstallWaitIdle: true,
    // 等待空闲时的轮询间隔（秒）。
    idlePollSeconds: 10,
    // 等空闲的最长时间（分钟）；超时则放弃本轮自动安装，下次检查再试。
    maxIdleWaitMinutes: 30,
    // 官方 stable feed 地址。
    feedUrl: DEFAULT_FEED_URL,
    // 桌面端安装目录。
    installDir: 'G:\\DeepSeek Harness',
    // 备份根目录（每次升级在其下建 dsh-auto-upgrade-<版本>-<时间>）。
    backupRoot: 'G:\\DSH\\backup',
    // 数字签名主题里必须包含的字符串。
    signerMustContain: 'DeepSeek',
    // 升级完成后向 ~/.dsh/软件升级迭代记录.md 追加一条记录。
    appendIterationRecord: true,
    // 升级完成后为「既有且已豁免旧版本」的三方插件键追加新版本精确豁免（不新增键）。
    writeExemptions: true,
    // 保留最近几个版本的安装包（清理更早的下载）。
    keepDownloads: 2,
    // 覆盖 npm 可执行文件路径（留空自动探测）。
    npmPath: '',
  }
}

/** 合并磁盘配置到默认值上。文件缺失/损坏时返回默认值。 */
export function loadConfig(file = paths().config) {
  const base = defaultConfig()
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
    for (const key of Object.keys(base)) {
      if (Object.prototype.hasOwnProperty.call(raw, key) && raw[key] !== null && raw[key] !== undefined) {
        base[key] = raw[key]
      }
    }
  } catch {
    // 文件不存在或损坏：使用默认值
  }
  return normalizeConfig(base)
}

/** 写配置：先写临时文件再改名，避免半截 JSON。 */
export function saveConfig(config, file = paths().config) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
  return config
}

/** 首次 apply 落盘：默认值 + 补丁里传入的 config。 */
export function seedConfig(file, patch) {
  if (existsSync(file)) return loadConfig(file)
  const seed = defaultConfig()
  if (patch !== null && typeof patch === 'object') {
    for (const key of Object.keys(seed)) {
      const value = patch[key]
      if (value !== undefined && value !== null && value !== '') seed[key] = value
    }
  }
  return saveConfig(normalizeConfig(seed), file)
}

/** 把任意来源的配置对象规整为合法值（类型、范围、枚举）。 */
export function normalizeConfig(input) {
  const d = defaultConfig()
  const out = {}
  const bool = (key) => {
    out[key] = typeof input[key] === 'boolean' ? input[key] : d[key]
  }
  const num = (key, min, max) => {
    const n = Number(input[key])
    out[key] = Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d[key]
  }
  const str = (key, allowEmpty = false) => {
    const s = typeof input[key] === 'string' ? input[key].trim() : ''
    out[key] = s === '' && !allowEmpty ? d[key] : s
  }
  bool('enabled')
  bool('autoInstall')
  bool('includeCli')
  bool('includeOfficialPlugins')
  num('checkIntervalHours', 0.5, 168)
  num('firstCheckDelaySeconds', 5, 3600)
  bool('autoInstallWaitIdle')
  num('idlePollSeconds', 3, 120)
  num('maxIdleWaitMinutes', 1, 1440)
  str('feedUrl')
  if (!/^https?:\/\//i.test(out.feedUrl)) out.feedUrl = d.feedUrl
  str('installDir')
  str('backupRoot')
  str('signerMustContain', true)
  bool('appendIterationRecord')
  bool('writeExemptions')
  num('keepDownloads', 1, 10)
  out.keepDownloads = Math.round(out.keepDownloads)
  str('npmPath', true)
  return out
}

/**
 * 把界面/接口提交的 patch 合入当前配置。
 * 返回 { ok, config, errors }；未知键忽略。
 */
export function applyConfigPatch(current, patch) {
  const errors = []
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    return { ok: false, config: current, errors: ['patch 必须是对象'] }
  }
  const next = { ...current }
  const d = defaultConfig()
  const boolKeys = ['enabled', 'autoInstall', 'includeCli', 'includeOfficialPlugins', 'autoInstallWaitIdle', 'appendIterationRecord', 'writeExemptions']
  for (const key of boolKeys) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      if (typeof patch[key] === 'boolean') next[key] = patch[key]
      else errors.push(`${key} 必须是布尔值`)
    }
  }
  const numKeys = {
    checkIntervalHours: [0.5, 168],
    firstCheckDelaySeconds: [5, 3600],
    idlePollSeconds: [3, 120],
    maxIdleWaitMinutes: [1, 1440],
    keepDownloads: [1, 10],
  }
  for (const [key, [min, max]] of Object.entries(numKeys)) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      const n = Number(patch[key])
      if (!Number.isFinite(n)) errors.push(`${key} 必须是数字`)
      else next[key] = Math.min(max, Math.max(min, key === 'keepDownloads' ? Math.round(n) : n))
    }
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'feedUrl')) {
    if (typeof patch.feedUrl === 'string' && /^https?:\/\//i.test(patch.feedUrl.trim())) next.feedUrl = patch.feedUrl.trim()
    else errors.push('feedUrl 必须是 http(s) 地址')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'installDir')) {
    if (typeof patch.installDir === 'string' && patch.installDir.trim() !== '') next.installDir = patch.installDir.trim()
    else errors.push('installDir 不能为空')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'backupRoot')) {
    if (typeof patch.backupRoot === 'string' && patch.backupRoot.trim() !== '') next.backupRoot = patch.backupRoot.trim()
    else errors.push('backupRoot 不能为空')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'signerMustContain')) {
    if (typeof patch.signerMustContain === 'string') next.signerMustContain = patch.signerMustContain.trim()
    else errors.push('signerMustContain 必须是字符串')
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'npmPath')) {
    if (typeof patch.npmPath === 'string') next.npmPath = patch.npmPath.trim()
    else errors.push('npmPath 必须是字符串')
  }
  const normalized = normalizeConfig({ ...d, ...next })
  return { ok: errors.length === 0, config: normalized, errors }
}
