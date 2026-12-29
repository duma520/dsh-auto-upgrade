/**
 * dsh-auto-upgrade — 常量与路径。
 *
 * 数据目录：~/.dsh/dsh-auto-upgrade/（可用环境变量 DSH_AUTO_UPGRADE_DATA_DIR 覆盖，
 * 便于测试时隔离）。安装目录默认 G:\DeepSeek Harness，可在配置里改。
 */

import { homedir } from 'node:os'
import { join } from 'node:path'

export const PLUGIN_ID = '@duma520/dsh-auto-upgrade'
export const PLUGIN_VERSION = '1.1.0'
export const API_PREFIX = '/@duma520/dsh-auto-upgrade/api'
export const APP_NAME = 'DeepSeek Harness'

/** 官方桌面端更新 feed（与安装目录 resources/app-update.yml 的 provider.url 一致）。 */
export const DEFAULT_FEED_URL = 'https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml'

/** GitHub Release 页面：仅作为界面上的辅助链接，不参与版本判定（判定只认官方 feed）。 */
export const GITHUB_RELEASES_URL = 'https://github.com/deepseek-ai/deepseek-harness/releases'

/** 全局 CLI 的 npm 包名。 */
export const CLI_PACKAGE = '@deepseek-ai/dsh'

/** 官方插件包名前缀：profile dependencies 里以它开头、版本为 semver 的包会被随版本升级。 */
export const OFFICIAL_SCOPE = '@deepseek-ai/'

/**
 * 升级流程各阶段。
 *
 * 阶段划分的依据是「谁在执行」：downloading → backing-up 由旧版本 App 内的插件执行；
 * installing 期间插件随旧 App 一起退出，由脱离进程树的 PowerShell worker 接手；
 * awaiting-stage-b / post-upgrade 由新版本 App 里的同一个插件在启动后继续。
 */
export const STAGES = {
  idle: { label: '尚未检查', percent: 0 },
  checking: { label: '正在检查更新', percent: 3 },
  'up-to-date': { label: '已是最新版本', percent: 100 },
  'update-available': { label: '发现新版本，等待手动升级', percent: 0 },
  'update-available-staged': { label: '发现灰度中的新版本，不自动升级', percent: 0 },
  'waiting-idle': { label: '等待运行中的会话结束', percent: 2 },
  downloading: { label: '正在下载安装包', percent: 5 },
  verifying: { label: '正在校验安装包（大小 / SHA512 / 数字签名）', percent: 52 },
  'backing-up': { label: '正在备份桌面端与 profile 快照', percent: 60 },
  installing: { label: '安装程序已启动，DSH 即将重启', percent: 75 },
  'awaiting-stage-b': { label: '新版本已启动，等待继续升级 CLI 与官方插件', percent: 80 },
  'post-upgrade': { label: '正在升级全局 CLI 与官方插件', percent: 84 },
  done: { label: '升级完成', percent: 100 },
  failed: { label: '升级失败', percent: 0 },
  cancelled: { label: '已取消', percent: 0 },
  'rolling-back': { label: '正在回滚到升级前版本', percent: 30 },
}

/** 处于这些阶段时不允许再次发起检查触发的自动安装（避免重复触发）。 */
export const ACTIVE_STAGES = new Set([
  'checking',
  'waiting-idle',
  'downloading',
  'verifying',
  'backing-up',
  'installing',
  'awaiting-stage-b',
  'post-upgrade',
  'rolling-back',
])

/** 插件数据目录。 */
export function dataDir() {
  const fromEnv = process.env.DSH_AUTO_UPGRADE_DATA_DIR
  if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
  return join(homedir(), '.dsh', 'dsh-auto-upgrade')
}

/** 各文件路径。传入 dir 可覆盖数据目录（测试用）。 */
export function paths(dir = dataDir()) {
  return {
    dir,
    config: join(dir, 'config.json'),
    state: join(dir, 'state.json'),
    pending: join(dir, 'pending.json'),
    plan: join(dir, 'worker-plan.json'),
    logsDir: join(dir, 'logs'),
    downloadsDir: join(dir, 'downloads'),
    historyDir: join(dir, 'history'),
  }
}

/** 桌面端 profile 目录（工程惯例：~/.dsh/profiles/desktop）。 */
export function desktopProfileDir() {
  return process.env.DSH_AUTO_UPGRADE_PROFILE_DIR || join(homedir(), '.dsh', 'profiles', 'desktop')
}

/** 用户级迭代记录（升级完成后由插件追加一条；不存在则跳过）。 */
export function dshIterationRecordPath() {
  return join(homedir(), '.dsh', '软件升级迭代记录.md')
}

/** 去掉前导 v 的版本字符串（只用于展示/比较前的规范化）。 */
export function normalizeVersion(v) {
  return String(v ?? '').trim().replace(/^v/i, '')
}
