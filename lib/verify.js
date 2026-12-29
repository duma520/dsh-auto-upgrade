/**
 * dsh-auto-upgrade — 安装包 / 版本校验。
 *
 * 自动安装的门槛（全部通过才算「可安装」）：
 *   1. 文件大小与 feed 的 size 一致；
 *   2. 文件 SHA-512（base64，与 feed 的 sha512 同口径）一致；
 *   3. Windows Authenticode 签名 Status=Valid，且签名证书 Subject 包含配置的 signerMustContain（默认 DeepSeek）。
 * 任何一项拿不到或对不上都按失败处理——宁可不升，不装来历不明的包。
 */

import { createHash } from 'node:crypto'
import { createReadStream, existsSync, openSync, closeSync, readFileSync, readSync, statSync } from 'node:fs'

/** 把字符串转成 PowerShell 单引号字面量。 */
function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`
}

/** 流式计算文件 SHA-512；onProgress(bytesRead, totalBytes) 可选。 */
export function sha512File(file, onProgress) {
  return new Promise((resolve, reject) => {
    const total = statSync(file).size
    const hash = createHash('sha512')
    let bytes = 0
    let lastReport = 0
    const stream = createReadStream(file, { highWaterMark: 1024 * 1024 })
    stream.on('data', (chunk) => {
      hash.update(chunk)
      bytes += chunk.length
      const now = Date.now()
      if (typeof onProgress === 'function' && (now - lastReport > 400 || bytes === total)) {
        lastReport = now
        try { onProgress(bytes, total) } catch { /* ignore */ }
      }
    })
    stream.on('error', reject)
    stream.on('end', () => {
      const digest = hash.digest()
      resolve({ sha512: digest.toString('base64'), hex: digest.toString('hex'), size: bytes })
    })
  })
}

/** 读取 PE 文件的版本信息（FileVersion / ProductVersion）。非 Windows 或读不到时返回 null 字段。 */
export async function readPeVersion(exePath, runCommandImpl) {
  if (!existsSync(exePath)) return { fileVersion: null, productVersion: null, error: '文件不存在' }
  const script = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    `$v=(Get-Item -LiteralPath ${psQuote(exePath)}).VersionInfo`,
    "@{ fileVersion=[string]$v.FileVersion; productVersion=[string]$v.ProductVersion; fileSize=(Get-Item -LiteralPath " + psQuote(exePath) + ').Length } | ConvertTo-Json -Compress',
  ].join('; ')
  const { runCommand } = runCommandImpl ?? await import('./util.js')
  const r = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeoutMs: 30_000 })
  if (r.code !== 0) return { fileVersion: null, productVersion: null, error: `powershell exit ${r.code}: ${(r.error || r.output || '').slice(0, 200)}` }
  try {
    const line = r.output.trim().split(/\r?\n/).filter(Boolean).pop()
    const obj = JSON.parse(line)
    return { fileVersion: String(obj.fileVersion || '').trim() || null, productVersion: String(obj.productVersion || '').trim() || null, fileSize: Number(obj.fileSize) || null }
  } catch (e) {
    return { fileVersion: null, productVersion: null, error: `无法解析版本输出: ${String(e.message ?? e)}` }
  }
}

/**
 * 校验 Authenticode 数字签名。
 * 返回 { status, valid, subject, thumbprint, message, signerOk }。
 */
export async function verifyAuthenticode(file, options = {}, runCommandImpl) {
  const { signerMustContain = 'DeepSeek' } = options
  if (!existsSync(file)) return { status: 'Missing', valid: false, subject: '', thumbprint: '', message: '文件不存在', signerOk: false }
  const script = [
    "$ErrorActionPreference='Stop'",
    '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
    `$s=Get-AuthenticodeSignature -LiteralPath ${psQuote(file)}`,
    "$c=$s.SignerCertificate",
    "@{ status=[string]$s.Status; statusMessage=[string]$s.StatusMessage; subject=if($c){[string]$c.Subject}else{''}; thumbprint=if($c){[string]$c.Thumbprint}else{''} } | ConvertTo-Json -Compress",
  ].join('; ')
  const { runCommand } = runCommandImpl ?? await import('./util.js')
  const r = await runCommand('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeoutMs: 60_000 })
  if (r.code !== 0) {
    return { status: 'Error', valid: false, subject: '', thumbprint: '', message: `powershell exit ${r.code}: ${(r.error || r.output || '').slice(0, 200)}`, signerOk: false }
  }
  try {
    const line = r.output.trim().split(/\r?\n/).filter(Boolean).pop()
    const obj = JSON.parse(line)
    const status = String(obj.status || '')
    const subject = String(obj.subject || '')
    const valid = status.toLowerCase() === 'valid'
    const signerOk = valid && (signerMustContain.trim() === '' || subject.toLowerCase().includes(signerMustContain.trim().toLowerCase()))
    return { status, valid, subject, thumbprint: String(obj.thumbprint || ''), message: String(obj.statusMessage || ''), signerOk }
  } catch (e) {
    return { status: 'Error', valid: false, subject: '', thumbprint: '', message: `无法解析签名输出: ${String(e.message ?? e)}`, signerOk: false }
  }
}

/**
 * 校验安装包（大小 / SHA512 / 数字签名）。
 * 返回 { ok, errors[], size, expectedSize, sha512, expectedSha512, signature }。
 */
export async function verifyInstaller(file, feed, options = {}) {
  const errors = []
  const out = { ok: false, errors, size: null, expectedSize: feed?.size ?? null, sha512: null, expectedSha512: feed?.sha512 ?? null, signature: null }
  if (!existsSync(file)) {
    errors.push('安装包文件不存在')
    return out
  }
  const st = statSync(file)
  out.size = st.size
  if (!(Number(feed?.size) > 0)) errors.push('feed 缺少有效的 size 字段')
  else if (st.size !== Number(feed.size)) errors.push(`大小不一致：期望 ${feed.size}，实际 ${st.size}`)

  try {
    const digest = await sha512File(file, options.onProgress)
    out.sha512 = digest.sha512
    if (typeof feed?.sha512 !== 'string' || feed.sha512.trim() === '') errors.push('feed 缺少 sha512 字段')
    else if (digest.sha512 !== feed.sha512.trim()) errors.push('SHA512 不一致')
  } catch (e) {
    errors.push(`计算 SHA512 失败：${String(e.message ?? e)}`)
  }

  try {
    const sig = await verifyAuthenticode(file, { signerMustContain: options.signerMustContain ?? 'DeepSeek' })
    out.signature = sig
    if (!sig.valid) errors.push(`数字签名无效：Status=${sig.status}${sig.message ? `（${sig.message}）` : ''}`)
    else if (!sig.signerOk) errors.push(`签名主体不符合预期：${sig.subject}`)
  } catch (e) {
    errors.push(`数字签名校验异常：${String(e.message ?? e)}`)
  }

  out.ok = errors.length === 0
  return out
}

/* ------------------------------------------------------------------ *
 *  app.asar 读取（只读 header 里需要的 JSON 条目，不解包整个归档）
 * ------------------------------------------------------------------ */

/** 读取 asar 内指定路径的字符串内容；失败返回 null。 */
export function readAsarFileEntry(asarPath, entryPath) {
  let fd
  try {
    fd = openSync(asarPath, 'r')
    const head = Buffer.alloc(16)
    readSync(fd, head, 0, 16, 0)
    const headerSize = head.readUInt32LE(4)
    const strSize = head.readUInt32LE(12)
    const strBuf = Buffer.alloc(strSize)
    readSync(fd, strBuf, 0, strSize, 16)
    const header = JSON.parse(strBuf.toString('utf8'))
    const base = 8 + headerSize
    let node = header
    for (const part of String(entryPath).split('/').filter(Boolean)) {
      if (node === null || typeof node !== 'object') return null
      if (node.files && Object.prototype.hasOwnProperty.call(node.files, part)) node = node.files[part]
      else if (Object.prototype.hasOwnProperty.call(node, part)) node = node[part]
      else return null
    }
    if (node === null || typeof node !== 'object' || node.size === undefined || node.offset === undefined) return null
    const size = Number(node.size)
    const offset = base + Number(node.offset)
    if (!Number.isFinite(size) || !Number.isFinite(offset) || size < 0 || size > 8 * 1024 * 1024) return null
    const buf = Buffer.alloc(size)
    readSync(fd, buf, 0, size, offset)
    return buf.toString('utf8')
  } catch {
    return null
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/** 读取 asar 内 JSON 文件并解析；失败返回 null。 */
export function readAsarJson(asarPath, entryPath) {
  const text = readAsarFileEntry(asarPath, entryPath)
  if (text === null) return null
  try { return JSON.parse(text) } catch { return null }
}

/**
 * 读取桌面端 resources/app.asar 内的版本信息。
 * 返回 { ok, shellVersion, runtimeVersion, dshVersion, nodeVersion, error }。
 */
export function readDesktopAsarVersions(asarPath) {
  if (!existsSync(asarPath)) return { ok: false, shellVersion: null, runtimeVersion: null, dshVersion: null, error: 'app.asar 不存在' }
  const root = readAsarJson(asarPath, 'package.json')
  const dshPkg = readAsarJson(asarPath, 'dsh/package.json')
  if (root === null && dshPkg === null) return { ok: false, shellVersion: null, runtimeVersion: null, dshVersion: null, error: 'app.asar 中读不到 package.json' }
  const runtimeVersion = typeof root?.version === 'string' ? root.version : null
  return {
    ok: true,
    shellVersion: runtimeVersion,
    runtimeVersion,
    dshVersion: typeof dshPkg?.version === 'string' ? dshPkg.version : null,
    name: typeof dshPkg?.name === 'string' ? dshPkg.name : null,
    error: null,
  }
}

/** 从 npm 的全局包安装位置读版本（package.json）。 */
export function readJsonVersion(pkgJsonPath) {
  try {
    const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    return typeof raw?.version === 'string' ? raw.version : null
  } catch {
    return null
  }
}

/** 列出 profile package.json 里的官方插件（@deepseek-ai/ 前缀且版本为 semver）。 */
export function listOfficialPackages(profilePkg) {
  const deps = profilePkg?.dependencies && typeof profilePkg.dependencies === 'object' ? profilePkg.dependencies : {}
  const out = []
  for (const [name, spec] of Object.entries(deps)) {
    if (!name.startsWith('@deepseek-ai/')) continue
    if (typeof spec !== 'string') continue
    if (/^(link:|file:|workspace:|git\+|https?:)/i.test(spec)) continue
    if (!/^\d+\.\d+\.\d+/.test(spec.replace(/^[\^~=]/, ''))) continue
    out.push({ name, spec: spec.replace(/^[\^~=]/, '') })
  }
  return out
}

/**
 * 找出全局 npm 的 npm.cmd。
 * 顺序：显式配置 → 环境变量 → 与 node.exe 同目录 → 常见安装目录 → WHERE 结果。
 */
export async function findNpm(explicit, runCommandImpl) {
  const candidates = []
  if (explicit && typeof explicit === 'string') candidates.push(explicit)
  if (process.env.DSH_AUTO_UPGRADE_NPM) candidates.push(process.env.DSH_AUTO_UPGRADE_NPM)
  if (process.platform === 'win32') {
    const nodeDir = process.env.DSH_AUTO_UPGRADE_NODE_DIR || 'C:\\Program Files\\nodejs'
    candidates.push(`${nodeDir}\\npm.cmd`)
    candidates.push('C:\\Program Files\\nodejs\\npm.cmd')
    candidates.push(`${process.env.ProgramFiles || 'C:\\Program Files'}\\nodejs\\npm.cmd`)
  }
  for (const c of candidates) {
    if (c && existsSync(c)) return c
  }
  const { runCommand } = runCommandImpl ?? await import('./util.js')
  try {
    const r = await runCommand(process.platform === 'win32' ? 'where' : 'which', ['npm'], { timeoutMs: 15_000 })
    if (r.code === 0) {
      const first = r.output.split(/\r?\n/).map((s) => s.trim()).find((s) => s && existsSync(s))
      if (first) return process.platform === 'win32' ? first : first
    }
  } catch {
    // ignore
  }
  return null
}
