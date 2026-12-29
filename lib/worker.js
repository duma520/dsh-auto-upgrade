/**
 * dsh-auto-upgrade — 脱离当前 DSH 进程树启动安装 worker。
 *
 * 关键点：安装程序需要停掉正在运行的 DeepSeek Harness，而我们（插件）就跑在它里面。
 * 直接 Start-Process 起的子进程要么随父进程被带走，要么被 Electron 的 job 杀掉；
 * 所以用 WMI Win32_Process.Create 让 Windows 服务来创建进程——它不属于本进程树，
 * DSH 退出后继续执行：等应用退出 → 静默安装 → 校验新版本 → 失败自动回滚 → 重新启动。
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 插件根目录（lib/ 的上一级）。 */
export function pluginRootDir() {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

export function upgradeWorkerScript() {
  return join(pluginRootDir(), 'scripts', 'upgrade-worker.ps1')
}

export function rollbackWorkerScript() {
  return join(pluginRootDir(), 'scripts', 'rollback-worker.ps1')
}

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`
}

/**
 * 通过 WMI 启动一个 PowerShell 脚本（脱离当前进程树）。
 * 返回 { ok, pid, error }。
 */
export async function launchDetachedPowerShell(scriptPath, args, runCommandImpl) {
  if (!existsSync(scriptPath)) return { ok: false, pid: null, error: `脚本不存在：${scriptPath}` }
  const argLine = args.map((a) => `"${String(a).replace(/"/g, '\\"')}"`).join(' ')
  const cmdLine = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${scriptPath}" ${argLine}`.trim()
  const ps = [
    "$ErrorActionPreference='Stop'",
    "$cmd = " + psQuote(cmdLine),
    '$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }',
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd; ProcessStartupInformation = $startup }',
    'if ($r.ReturnValue -ne 0) { Write-Output ("WMI_FAIL " + $r.ReturnValue); exit 1 }',
    'Write-Output ("PID=" + $r.ProcessId)',
  ].join('; ')
  const { runCommand } = runCommandImpl ?? await import('./util.js')
  const r = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ps], { timeoutMs: 30_000 })
  const out = String(r.output || '').trim()
  const pidMatch = out.match(/PID=(\d+)/)
  if (r.code === 0 && pidMatch) return { ok: true, pid: Number(pidMatch[1]), error: null }
  return { ok: false, pid: null, error: `WMI 启动失败（exit ${r.code}）：${(r.error || out || '无输出').slice(0, 300)}` }
}

/**
 * 写 worker-plan.json 并通过 WMI 启动升级 worker。
 * 返回 { ok, pid, planPath, error }。
 */
export async function launchUpgradeWorker(plan, dataDir, runCommandImpl) {
  mkdirSync(dataDir, { recursive: true })
  const planPath = join(dataDir, 'worker-plan.json')
  try {
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  } catch (e) {
    return { ok: false, pid: null, planPath, error: `写入 worker 计划失败：${String(e?.message ?? e)}` }
  }
  const res = await launchDetachedPowerShell(upgradeWorkerScript(), ['-PlanFile', planPath], runCommandImpl)
  return { ...res, planPath }
}

/** 写回滚计划并通过 WMI 启动回滚 worker。 */
export async function launchRollbackWorker(plan, dataDir, runCommandImpl) {
  mkdirSync(dataDir, { recursive: true })
  const planPath = join(dataDir, 'rollback-plan.json')
  try {
    writeFileSync(planPath, `${JSON.stringify(plan, null, 2)}\n`, 'utf8')
  } catch (e) {
    return { ok: false, pid: null, planPath, error: `写入回滚计划失败：${String(e?.message ?? e)}` }
  }
  const res = await launchDetachedPowerShell(rollbackWorkerScript(), ['-PlanFile', planPath], runCommandImpl)
  return { ...res, planPath }
}
