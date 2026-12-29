/**
 * 重启后实机验证脚本（由 restart-detached.ps1 的 -VerifyCommand 调用，也可手动运行）。
 * 只读：检查插件是否真的被宿主加载并完成了首次自动检查。
 * 退出码 0 = 通过；1 = 未通过（stdout 里有逐项结果）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const dir = join(homedir(), '.dsh', 'dsh-auto-upgrade')
const lines = []
let ok = true
function check(name, cond, detail = '') {
  if (!cond) ok = false
  lines.push(`${cond ? 'PASS' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`)
}
function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null }
}

// 最老的 DeepSeek Harness 进程启动时间（证明当前跑的是重启后的新进程）
const ps = spawnSync('powershell.exe', ['-NoProfile', '-Command',
  "$p = Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Sort-Object StartTime | Select-Object -First 1; if ($p) { \"$($p.Id)|$($p.StartTime.ToUniversalTime().ToString('o'))\" } else { 'NONE' }"], { encoding: 'utf8' })
const procInfo = String(ps.stdout || '').trim()
const procStart = procInfo.includes('|') ? Date.parse(procInfo.split('|')[1]) : NaN

lines.push(`[verify-live] ${new Date().toISOString()} dataDir=${dir}`)
const cfg = readJson(join(dir, 'config.json'))
check('config.json 存在且为对象', !!cfg && typeof cfg === 'object', cfg ? `${Object.keys(cfg).length} 键` : '缺失')
if (cfg) {
  check('enabled=true', cfg.enabled === true)
  check('autoInstall=true', cfg.autoInstall === true)
  check('includeCli=true', cfg.includeCli === true)
  check('includeOfficialPlugins=true', cfg.includeOfficialPlugins === true)
  check('firstCheckDelaySeconds=25', Number(cfg.firstCheckDelaySeconds) === 25)
  check('feedUrl 指向官方 stable feed', String(cfg.feedUrl || '').includes('download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml'))
}
const st = readJson(join(dir, 'state.json'))
check('state.json 存在且为对象', !!st && typeof st === 'object', st ? `stage=${st.stage}` : '缺失')
check('检测到 DeepSeek Harness 进程且取得启动时间', Number.isFinite(procStart), procInfo)
if (st) {
  check('首次自动检查已结束（stage=up-to-date）', st.stage === 'up-to-date', `stage=${st.stage} msg=${st.message || ''}`)
  check('currentVersion=0.3.0-rc.4', st.check?.currentVersion === '0.3.0-rc.4', `currentVersion=${st.check?.currentVersion}`)
  check('状态提示包含线上 feed 版本 0.3.0-rc.4', String(st.message || '').includes('0.3.0-rc.4'), `message=${st.message || ''}`)
  check('最近一次检查成功（check.lastOk=true）', st.check?.lastOk === true, `error=${st.check?.error ?? '无'}`)
  const lastAt = Date.parse(st.check?.lastAt || '')
  check('自动检查发生在本次进程启动之后（插件确由新进程加载）',
    Number.isFinite(lastAt) && Number.isFinite(procStart) && lastAt >= procStart - 2000,
    `lastAt=${st.check?.lastAt} processStart=${Number.isFinite(procStart) ? new Date(procStart).toISOString() : '未知'}`)
  check('stage 非错误态', !['failed', 'error'].includes(st.stage))
}
check('无遗留 pending.json（没有卡在半途的升级）', !existsSync(join(dir, 'pending.json')))
lines.push(`state.json: ${st ? JSON.stringify(st) : 'null'}`)

lines.push(`[verify-live] oldest DeepSeek Harness process: ${procInfo}`)
const indexPath = fileURLToPath(new URL('../lib/index.js', import.meta.url))
const exeMtime = existsSync(indexPath) ? statSync(indexPath).mtime.toISOString() : ''
lines.push(`[verify-live] lib/index.js mtime: ${exeMtime}`)
if (Number.isFinite(procStart) && exeMtime) {
  check('进程启动时间晚于插件代码修改时间（加载的是新代码）', procStart >= Date.parse(exeMtime) - 2000, `processStart=${new Date(procStart).toISOString()} mtime=${exeMtime}`)
}

lines.push(`[verify-live] RESULT: ${ok ? 'ALL PASS' : 'HAS FAILURES'}`)
process.stdout.write(lines.join('\n') + '\n')
process.exit(ok ? 0 : 1)
