/**
 * dsh-auto-upgrade — 升级前备份。
 *
 * 每次升级新建独立目录：<backupRoot>\dsh-auto-upgrade-<目标版本>-<YYYYMMDD-HHMMSS>\
 *   ├─ desktop-<旧版本>\      整目录 robocopy 副本（可回滚）
 *   ├─ profile-snapshot\      关系升级成败的几个 profile 文件
 *   ├─ feed.yml               本次校验所用的 feed 原文（事后可复核）
 *   ├─ installer-info.json    安装包路径 / 大小 / SHA512 / 签名主体摘要
 *   └─ meta.json
 * 备份目录一旦建好就不再改写；同名已存在时追加序号。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { stampCompact } from './util.js'

export const PROFILE_SNAPSHOT_FILES = [
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'cordis.patch.yml',
  'cordis.yml',
  'compatibility.json',
]

/** 新建本次升级的备份目录路径（不创建）。 */
export function newBackupDir(backupRoot, targetVersion, date = new Date()) {
  const base = `dsh-auto-upgrade-${String(targetVersion).replace(/[^\w.-]/g, '_')}-${stampCompact(date)}`
  let dir = join(backupRoot, base)
  let i = 1
  while (existsSync(dir)) {
    dir = join(backupRoot, `${base}-${i}`)
    i += 1
  }
  return dir
}

/** 复制 profile 的关键文件快照；返回复制成功的文件名列表。 */
export function snapshotProfile(profileDir, destDir) {
  mkdirSync(destDir, { recursive: true })
  const copied = []
  for (const name of PROFILE_SNAPSHOT_FILES) {
    const src = join(profileDir, name)
    try {
      if (existsSync(src) && statSync(src).isFile()) {
        copyFileSync(src, join(destDir, name))
        copied.push(name)
      }
    } catch {
      // 单个文件复制失败继续其余
    }
  }
  return copied
}

/**
 * 整目录备份（robocopy）。
 * 返回 { ok, exitCode, files? }；robocopy 退出码 0~7 为成功。
 */
export async function copyDirectory(src, dst, runCommandImpl, options = {}) {
  const { runCommand } = runCommandImpl ?? await import('./util.js')
  mkdirSync(dst, { recursive: true })
  const r = await runCommand('robocopy', [src, dst, '/E', '/COPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NJH', '/NJS', '/NP'], {
    timeoutMs: options.timeoutMs ?? 15 * 60 * 1000,
    onLine: options.onLine,
  })
  const ok = r.code !== null && r.code >= 0 && r.code <= 7
  return { ok, exitCode: r.code, error: r.error, timedOut: r.timedOut, aborted: r.aborted }
}

/** 目录里文件数与总字节数（仅用于日志/校验）。 */
export function dirStats(dir) {
  let files = 0
  let bytes = 0
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) {
        const sub = dirStats(p)
        files += sub.files
        bytes += sub.bytes
      } else if (entry.isFile()) {
        files += 1
        bytes += statSync(p).size
      }
    }
  } catch {
    // ignore
  }
  return { files, bytes }
}

/**
 * 执行一次完整备份。
 * 返回 { ok, backupDir, desktopBackupDir, profileCopied, meta, error }。
 */
export async function performBackup(params, runCommandImpl) {
  const {
    installDir,
    profileDir,
    backupRoot,
    fromVersion,
    targetVersion,
    feedText,
    installer,
    feed,
    onLog,
    onProgress,
    exeName = 'DeepSeek Harness.exe',
  } = params
  const log = (line) => { if (typeof onLog === 'function') onLog(line) }
  const backupDir = newBackupDir(backupRoot, targetVersion)
  const desktopBackupDir = join(backupDir, `desktop-${fromVersion || 'unknown'}`)
  const exePath = join(installDir, exeName)
  try {
    mkdirSync(backupDir, { recursive: true })
    if (!existsSync(exePath)) return { ok: false, backupDir, desktopBackupDir, error: `安装目录里找不到 ${exeName}：${installDir}` }

    log(`开始整目录备份：${installDir} → ${desktopBackupDir}`)
    onProgress?.(62, '正在备份桌面端程序目录…')
    const copy = await copyDirectory(installDir, desktopBackupDir, runCommandImpl, {
      onLine: (line) => { if (/error|failed|拒绝访问|错误/i.test(line)) log(`[robocopy] ${line}`) },
    })
    if (!copy.ok) {
      return { ok: false, backupDir, desktopBackupDir, error: `robocopy 失败（exit ${copy.exitCode}${copy.error ? `, ${copy.error}` : ''}）` }
    }
    const stats = dirStats(desktopBackupDir)
    log(`整目录备份完成：${stats.files} 个文件，${(stats.bytes / 1048576).toFixed(1)} MB`)
    if (!existsSync(join(desktopBackupDir, exeName)) || statSync(join(desktopBackupDir, exeName)).size === 0) {
      return { ok: false, backupDir, desktopBackupDir, error: '备份校验失败：备份目录里缺少主程序或大小为 0' }
    }

    onProgress?.(66, '正在备份 profile 快照…')
    const profileCopied = snapshotProfile(profileDir, join(backupDir, 'profile-snapshot'))
    log(`profile 快照已备份（${profileCopied.length} 个文件：${profileCopied.join(', ') || '无'}）`)

    try { writeFileSync(join(backupDir, 'feed.yml'), String(feedText ?? ''), 'utf8') } catch { /* ignore */ }
    try {
      writeFileSync(join(backupDir, 'installer-info.json'), `${JSON.stringify({
        path: installer?.path ?? null,
        fileName: installer?.fileName ?? null,
        size: installer?.size ?? null,
        sha512: installer?.sha512 ?? null,
        signatureSubject: installer?.signature?.subject ?? null,
        signatureStatus: installer?.signature?.status ?? null,
        feed: { version: feed?.version ?? null, sha512: feed?.sha512 ?? null, size: feed?.size ?? null, stagingPercentage: feed?.stagingPercentage ?? null },
      }, null, 2)}\n`, 'utf8')
    } catch { /* ignore */ }

    const meta = {
      createdAt: new Date().toISOString(),
      fromVersion: fromVersion ?? null,
      targetVersion,
      installDir,
      desktopBackupDir,
      installerPath: installer?.path ?? null,
      exeName,
      files: stats.files,
      bytes: stats.bytes,
      profileDir,
      profileCopied,
    }
    try { writeFileSync(join(backupDir, 'meta.json'), `${JSON.stringify(meta, null, 2)}\n`, 'utf8') } catch { /* ignore */ }
    log(`备份目录就绪：${backupDir}`)
    return { ok: true, backupDir, desktopBackupDir, profileCopied, meta }
  } catch (e) {
    return { ok: false, backupDir, desktopBackupDir, error: `备份异常：${String(e?.message ?? e)}` }
  }
}
