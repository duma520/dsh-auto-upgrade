/**
 * dsh-auto-upgrade — 阶段 B：新版本启动后的收尾。
 *
 * 桌面端本身由安装包升完了；这里继续把同一个 DSH 版本扩展到「全局 CLI」和「profile 里的官方插件」，
 * 并为既有（已豁免过旧版本的三方）兼容性条目追加新版本的精确豁免，最后做一次逐项终验并记入历史。
 * 任何一步失败不会把已升好的桌面端弄坏，但整体结果会如实标记为 failed 并列出失败项。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { CLI_PACKAGE, dshIterationRecordPath, paths } from './constants.js'
import { PLUGIN_VERSION } from './constants.js'
import { listOfficialPackages, readDesktopAsarVersions, readJsonVersion, readPeVersion, findNpm } from './verify.js'
import { runCommand, stampCompact } from './util.js'

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}

function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

/* ------------------------------------------------------------------ *
 *  兼容性豁免：只对「已包含旧版本」的既有键追加新版本，绝不新增键
 * ------------------------------------------------------------------ */

export function updateCompatibilityExemptions(compatPath, fromVersion, targetVersion) {
  const result = { ok: true, path: compatPath, added: [], already: [], untouched: [] }
  if (!fromVersion || !targetVersion || fromVersion === targetVersion) {
    result.ok = false
    result.reason = '版本参数无效'
    return result
  }
  const data = readJson(compatPath)
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    result.ok = false
    result.reason = 'compatibility.json 不存在或不是对象'
    return result
  }
  // 该文件形如 { "versionExemptions": { "pkg@ver": ["0.3.0-rc.1", ...] } } 或直接为映射，两种都兼容。
  const container = (data.versionExemptions && typeof data.versionExemptions === 'object' && !Array.isArray(data.versionExemptions))
    ? data.versionExemptions
    : ((data.exemptions && typeof data.exemptions === 'object' && !Array.isArray(data.exemptions)) ? data.exemptions : data)
  let changed = false
  for (const [key, value] of Object.entries(container)) {
    if (!Array.isArray(value)) continue
    const versions = value.map((v) => String(v))
    if (!versions.includes(fromVersion)) { result.untouched.push(key); continue }
    if (versions.includes(targetVersion)) { result.already.push(key); continue }
    value.push(targetVersion)
    result.added.push(key)
    changed = true
  }
  if (changed) {
    try {
      writeJsonAtomic(compatPath, data)
    } catch (e) {
      result.ok = false
      result.reason = `写入 compatibility.json 失败：${String(e?.message ?? e)}`
    }
  }
  return result
}

/* ------------------------------------------------------------------ *
 *  终验
 * ------------------------------------------------------------------ */

export async function verifyPostUpgrade({ config, targetVersion, fromVersion, profileDir, globalRoot, exePath, asarPath }) {
  const checks = []
  const exeVer = await readPeVersion(exePath)
  checks.push({ name: '桌面端主程序版本', expected: targetVersion, actual: exeVer.fileVersion, ok: exeVer.fileVersion === targetVersion })
  const asar = readDesktopAsarVersions(asarPath)
  checks.push({ name: '桌面端运行时版本（app.asar）', expected: targetVersion, actual: asar.runtimeVersion, ok: asar.ok && asar.runtimeVersion === targetVersion })
  checks.push({ name: '桌面端内置 dsh 版本（app.asar/dsh）', expected: targetVersion, actual: asar.dshVersion, ok: asar.ok && asar.dshVersion === targetVersion })

  const profilePkgPath = join(profileDir, 'package.json')
  const profilePkg = readJson(profilePkgPath)
  const official = listOfficialPackages(profilePkg)
  const officialRows = []
  for (const { name } of official) {
    const installed = join(profileDir, 'node_modules', ...name.split('/'), 'package.json')
    const actual = readJsonVersion(installed)
    officialRows.push({ name, expected: targetVersion, actual, ok: actual === targetVersion })
  }
  checks.push({ name: 'profile 官方插件', expected: official.map((o) => o.name), actual: officialRows.map((r) => `${r.name}@${r.actual ?? '缺失'}`), ok: officialRows.every((r) => r.ok) })

  let cliActual = null
  let cliPath = null
  if (globalRoot) {
    cliPath = join(globalRoot, ...CLI_PACKAGE.split('/'), 'package.json')
    cliActual = readJsonVersion(cliPath)
  }
  checks.push({ name: '全局 CLI 版本', expected: targetVersion, actual: cliActual, ok: cliActual === targetVersion, path: cliPath })

  const compatPath = join(profileDir, 'compatibility.json')
  const compat = readJson(compatPath)
  // 兼容性豁免：原本已包含旧版本的键必须也包含新版本（没有旧版本的键不归本插件管）
  let compatOk = true
  const missingCompat = []
  if (compat && typeof compat === 'object' && fromVersion) {
    const container = (compat.versionExemptions && typeof compat.versionExemptions === 'object' && !Array.isArray(compat.versionExemptions)) ? compat.versionExemptions : compat
    for (const [key, value] of Object.entries(container)) {
      if (!Array.isArray(value)) continue
      const versions = value.map((v) => String(v))
      if (versions.includes(fromVersion) && !versions.includes(targetVersion)) {
        compatOk = false
        missingCompat.push(key)
      }
    }
  }
  checks.push({ name: '既有版本豁免包含新版本', expected: targetVersion, actual: compatOk ? '全部覆盖' : `未覆盖：${missingCompat.join('、')}`, ok: compatOk })

  return { ok: checks.every((c) => c.ok), checks }
}

/* ------------------------------------------------------------------ *
 *  迭代记录追加
 * ------------------------------------------------------------------ */

/**
 * 在 ~/.dsh/软件升级迭代记录.md 的「下次改动模板」之前插入一条自动升级记录。
 * 已存在同一版本同一时间的记录则跳过。返回 { appended, path, reason? }。
 */
export function appendIterationRecord({ fromVersion, targetVersion, backupDir, checks, errors, when = new Date(), file = dshIterationRecordPath() }) {
  if (!existsSync(file)) return { appended: false, path: file, reason: '记录文件不存在' }
  try {
    const text = readFileSync(file, 'utf8')
    const dateStr = `${when.getFullYear()}-${String(when.getMonth() + 1).padStart(2, '0')}-${String(when.getDate()).padStart(2, '0')} ${String(when.getHours()).padStart(2, '0')}:${String(when.getMinutes()).padStart(2, '0')}`
    const marker = `自动升级 v${targetVersion}（dsh-auto-upgrade ${PLUGIN_VERSION}）`
    if (text.includes(`## ${dateStr} ${marker}`)) return { appended: false, path: file, reason: '本次记录已存在' }
    const lines = []
    lines.push(`## ${dateStr} ${marker}`)
    lines.push('')
    lines.push(`- 版本变化：桌面端 ${fromVersion} → ${targetVersion}（安装包校验通过：大小 / SHA512 / Authenticode 签名）`)
    lines.push(`- 升级前备份目录：\`${backupDir}\``)
    for (const c of checks) {
      const actual = Array.isArray(c.actual) ? c.actual.join('、') : String(c.actual ?? '未取得')
      lines.push(`- ${c.name}：${c.ok ? '通过' : '未通过'}（期望 ${Array.isArray(c.expected) ? c.expected.join('、') : c.expected}，实际 ${actual}）`)
    }
    lines.push(`- 结果：${errors.length === 0 ? '成功' : `失败（${errors.join('；')}）`}`)
    lines.push('')
    const block = `${lines.join('\n')}\n`
    const idx = text.indexOf('## 下次改动模板')
    const next = idx >= 0 ? `${text.slice(0, idx)}${block}${text.slice(idx)}` : `${text.trimEnd()}\n\n${block}`
    const tmp = `${file}.tmp-${process.pid}`
    writeFileSync(tmp, next, 'utf8')
    renameSync(tmp, file)
    return { appended: true, path: file }
  } catch (e) {
    return { appended: false, path: file, reason: String(e?.message ?? e) }
  }
}

/* ------------------------------------------------------------------ *
 *  阶段 B 主流程
 * ------------------------------------------------------------------ */

/**
 * @param {object} params
 * @param {object} params.pending   pending.json 内容
 * @param {object} params.config    插件配置
 * @param {import('./state.js').Store} params.store
 * @param {string} params.profileDir
 * @param {object} [params.runCommandImpl]
 */
export async function runStageB({ pending, config, store, profileDir, runCommandImpl, deps = {} }) {
  const log = (line) => store.log(line)
  const readPeVersionImpl = deps.readPeVersion ?? ((exe, runner) => readPeVersion(exe, runner))
  const verifyImpl = deps.verifyPostUpgrade ?? verifyPostUpgrade
  const appendRecordImpl = deps.appendIterationRecord ?? appendIterationRecord
  const errors = []
  const target = String(pending.targetVersion)
  const from = String(pending.fromVersion ?? '')
  const installDir = String(pending.installDir || config.installDir)
  const exePath = join(installDir, pending.exeName || 'DeepSeek Harness.exe')
  const asarPath = join(installDir, 'resources', 'app.asar')
  const result = { ok: false, errors, checks: [], completedAt: null }

  store.setStage('post-upgrade', { message: `新版本 ${target} 已启动，正在升级全局 CLI 与官方插件` })
  log(`阶段 B 开始：${from} → ${target}`)

  // 1. 先确认桌面端本体确实是目标版本。
  const exeVer = await readPeVersionImpl(exePath, runCommandImpl)
  log(`桌面端主程序版本：${exeVer.fileVersion ?? exeVer.error ?? '未知'}`)
  if (exeVer.fileVersion !== target) {
    errors.push(`桌面端版本不是目标版本（实际 ${exeVer.fileVersion ?? '未知'}）`)
    result.failMessage = `升级后校验失败：${errors[0]}`
    result.completedAt = new Date().toISOString()
    return result
  }

  // 2. 官方插件（走新桌面端自带的 dsh.cmd，即 Electron 的 Node + 自带 pnpm）。
  const wantOfficial = pending.includeOfficialPlugins ?? config.includeOfficialPlugins
  if (wantOfficial) {
    const profilePkgPath = join(profileDir, 'package.json')
    const profilePkg = readJson(profilePkgPath)
    const official = listOfficialPackages(profilePkg)
    const outdated = official.filter(({ name }) => readJsonVersion(join(profileDir, 'node_modules', ...name.split('/'), 'package.json')) !== target)
    log(`官方插件：共 ${official.length} 个，需升级/校正 ${outdated.length} 个（目标 ${target}）`)
    if (outdated.length > 0) {
      store.progress(86, `正在升级官方插件（${outdated.length} 个）…`)
      const dshCmd = join(installDir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
      if (!existsSync(dshCmd)) {
        errors.push(`找不到新桌面端自带的 dsh.cmd：${dshCmd}`)
      } else {
        const scriptPath = join(store.paths.dir, 'run-official-upgrade.cmd')
        try {
          mkdirSync(dirname(scriptPath), { recursive: true })
          const writeCmd = (pkgs) => writeFileSync(scriptPath, `@echo off\r\ncall "${dshCmd}" plugin --profile desktop add ${pkgs.map((p) => `"${p}@${target}"`).join(' ')}\r\n`, 'utf8')
          writeCmd(outdated.map((o) => o.name))
          log(`执行：dsh plugin --profile desktop add ${outdated.map((o) => `${o.name}@${target}`).join(' ')}`)
          let r = await runCommand('cmd.exe', ['/d', '/c', scriptPath], { timeoutMs: 15 * 60 * 1000, onLine: (l) => log(`[official-plugins] ${l}`) })
          log(`官方插件批量升级进程退出码=${r.code}${r.timedOut ? '（超时）' : ''}${r.error ? ` ${r.error}` : ''}`)
          // 兜底：若批量失败，逐个重试仍未到目标版本的包。
          let still = outdated.filter(({ name }) => readJsonVersion(join(profileDir, 'node_modules', ...name.split('/'), 'package.json')) !== target)
          if (r.code !== 0 || still.length > 0) {
            for (const pkg of still) {
              log(`逐个重试：${pkg.name}@${target}`)
              writeCmd([pkg.name])
              const one = await runCommand('cmd.exe', ['/d', '/c', scriptPath], { timeoutMs: 5 * 60 * 1000, onLine: (l) => log(`[official-plugins] ${l}`) })
              log(`  ${pkg.name} 退出码=${one.code}${one.timedOut ? '（超时）' : ''}`)
            }
          }
        } catch (e) {
          errors.push(`官方插件升级异常：${String(e?.message ?? e)}`)
        }
        for (const { name } of official) {
          const actual = readJsonVersion(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'))
          if (actual !== target) errors.push(`官方插件 ${name} 未到目标版本（实际 ${actual ?? '缺失'}）`)
        }
        try { writeFileSync(scriptPath, '@echo off\r\n', 'utf8') } catch { /* ignore */ }
      }
    }
  } else {
    log('已按配置跳过官方插件升级（includeOfficialPlugins=false）')
  }

  // 3. 全局 CLI。
  const wantCli = pending.includeCli ?? config.includeCli
  if (wantCli) {
    store.progress(92, '正在升级全局 CLI…')
    const npm = await findNpm(config.npmPath, runCommandImpl)
    if (!npm) {
      errors.push('找不到 npm，无法升级全局 CLI')
    } else {
      log(`使用 npm：${npm}`)
      const scriptPath = join(store.paths.dir, 'run-cli-upgrade.cmd')
      try {
        mkdirSync(dirname(scriptPath), { recursive: true })
        writeFileSync(scriptPath, `@echo off\r\ncall "${npm}" install -g ${CLI_PACKAGE}@${target} --no-audit --no-fund\r\n`, 'utf8')
        log(`执行：npm install -g ${CLI_PACKAGE}@${target}`)
        const r = await runCommand('cmd.exe', ['/d', '/c', scriptPath], { timeoutMs: 15 * 60 * 1000, onLine: (l) => log(`[npm] ${l}`) })
        log(`npm 进程退出码=${r.code}${r.timedOut ? '（超时）' : ''}${r.error ? ` ${r.error}` : ''}`)
      } catch (e) {
        errors.push(`全局 CLI 升级异常：${String(e?.message ?? e)}`)
      }
      try { writeFileSync(scriptPath, '@echo off\r\n', 'utf8') } catch { /* ignore */ }
    }
  } else {
    log('已按配置跳过全局 CLI 升级（includeCli=false）')
  }

  // 4. 兼容性豁免追加（仅既有键）。
  if (config.writeExemptions) {
    store.progress(96, '正在登记既有插件的版本豁免…')
    const compatPath = join(profileDir, 'compatibility.json')
    const upd = updateCompatibilityExemptions(compatPath, from, target)
    if (!upd.ok) {
      log(`兼容性豁免未更新：${upd.reason ?? '原因未知'}`)
    } else {
      log(`兼容性豁免：新增覆盖 ${upd.added.length} 个键（${upd.added.join(', ') || '无'}），已存在 ${upd.already.length} 个，未涉及旧版本的键 ${upd.untouched.length} 个`)
    }
  } else {
    log('已按配置跳过兼容性豁免更新（writeExemptions=false）')
  }

  // 5. 终验。
  store.progress(98, '正在逐项终验…')
  let globalRoot = null
  try {
    // 只有要校验全局 CLI 时才需要探测 npm root -g；否则这一步纯属浪费（且探测 npm 可能耗时数秒）。
    const npm = wantCli ? await findNpm(config.npmPath, runCommandImpl) : null
    if (npm) {
      // 用批处理包一层：npm 路径常含空格，直接拼 `cmd /c "<npm>" root -g` 会被 cmd 的引号规则吃掉。
      const rootScript = join(store.paths.dir, 'run-npm-root.cmd')
      writeFileSync(rootScript, `@echo off\r\ncall "${npm}" root -g\r\n`, 'utf8')
      const r = await runCommand('cmd.exe', ['/d', '/c', rootScript], { timeoutMs: 30_000 })
      const lines = String(r.output || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      const cand = lines.reverse().find((l) => /node_modules/i.test(l) || /[\\/]npm[\\/]?$/.test(l))
      if (cand) globalRoot = cand
      else if (r.code === 0) globalRoot = lines[lines.length - 1] ?? null
      try { writeFileSync(rootScript, '@echo off\r\n', 'utf8') } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  const fixtureRoot = pending.globalRootOverride
  if (fixtureRoot) globalRoot = fixtureRoot
  // 终验里的官方插件检查范围：若跳过了官方插件升级，则只检查 exe/运行时/CLI
  const verification = await verifyImpl({ config, targetVersion: target, fromVersion: from, profileDir, globalRoot, exePath, asarPath })
  let checks = verification.checks
  if (!wantOfficial) checks = checks.filter((c) => c.name !== 'profile 官方插件')
  if (!wantCli) checks = checks.filter((c) => c.name !== '全局 CLI 版本')
  result.checks = checks
  for (const c of checks) {
    log(`终验 · ${c.name}：${c.ok ? '通过' : '未通过'}（实际 ${Array.isArray(c.actual) ? c.actual.join('、') : (c.actual ?? '未取得')}）`)
    if (!c.ok) errors.push(`${c.name} 未通过（实际 ${Array.isArray(c.actual) ? c.actual.join('、') : (c.actual ?? '未取得')}）`)
  }

  result.ok = errors.length === 0
  result.completedAt = new Date().toISOString()
  result.fromVersion = from
  result.targetVersion = target

  // 6. 历史记录落盘。
  try {
    const histFile = join(store.paths.historyDir, `${target}-${stampCompact()}.json`)
    mkdirSync(dirname(histFile), { recursive: true })
    writeFileSync(histFile, `${JSON.stringify({ pluginVersion: PLUGIN_VERSION, backupDir: pending.backupDir ?? null, ...result }, null, 2)}\n`, 'utf8')
    result.historyFile = histFile
  } catch { /* ignore */ }

  // 7. 可选：向用户级迭代记录追加。
  if (config.appendIterationRecord) {
    const rec = appendRecordImpl({ fromVersion: from, targetVersion: target, backupDir: pending.backupDir ?? '', checks, errors })
    log(rec.appended ? `已追加到迭代记录：${rec.path}` : `迭代记录未追加：${rec.reason ?? '未知'}`)
  }

  if (result.ok) {
    // 终态由调用方（Engine._runStageB）在 pending.json 落盘之后再写入，
    // 避免「界面已显示完成、pending 还是 installing」的竞态。
    result.doneMessage = `已升级到 ${target}（桌面端 + 官方插件${wantCli ? ' + 全局 CLI' : ''}）`
    log(`阶段 B 完成：全部通过`)
    result.errors = []
  } else {
    result.failMessage = `升级部分失败：${errors[0]}`
    log(`阶段 B 完成但存在失败项：${errors.join('；')}`)
    result.errors = errors
  }
  return result
}
