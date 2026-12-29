/**
 * 官方更新 feed（electron-updater 的 latest.yml 格式）解析与拉取。
 *
 * 只解析我们需要的字段（version / files / path / sha512 / size / releaseDate /
 * stagingPercentage），因此写了一个只覆盖该子集的 YAML 解析器——不引入额外依赖。
 * 真实样例（2026-12-18 抓取）：
 *   version: 0.3.0-rc.4
 *   files:
 *     - url: >-
 *         https://download.deepseek.com/.../deepseek-harness-0.3.0-rc.4-win-x64.exe
 *       sha512: >-
 *         v17xQYa8...
 *       size: 312770288
 *   path: >-
 *     https://...
 *   sha512: >-
 *     v17xQYa8...
 *   releaseDate: '2026-12-17T12:00:43.452Z'
 *   stagingPercentage: 10
 */

import { normalizeVersion } from './constants.js'
import { isValidVersion } from './semver.js'

function stripQuotes(text) {
  const s = text.trim()
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'")
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return s
}

function indentOf(line) {
  const m = /^([ \t]*)/.exec(line)
  return m ? m[1].length : 0
}

/**
 * 读一个标量：内联值，或折叠/字面块（>- / > / |- / |），或内联空值后跟的缩进块。
 * 返回 { value, next }，next 为下一个待读行号。
 */
function readScalar(lines, i, inline, keyIndent) {
  const v = inline.trim()
  if (v === '' || v === '>-' || v === '>' || v === '|-' || v === '|') {
    const blockLines = []
    let j = i + 1
    while (j < lines.length) {
      const line = lines[j]
      if (line.trim() === '') {
        blockLines.push('')
        j += 1
        continue
      }
      if (indentOf(line) <= keyIndent) break
      blockLines.push(line)
      j += 1
    }
    // 去掉尾部空行与公共缩进
    while (blockLines.length > 0 && blockLines[blockLines.length - 1].trim() === '') blockLines.pop()
    const nonEmpty = blockLines.filter((l) => l.trim() !== '')
    const minIndent = nonEmpty.length === 0 ? 0 : Math.min(...nonEmpty.map(indentOf))
    const dedented = blockLines.map((l) => (l.trim() === '' ? '' : l.slice(minIndent)))
    if (v === '>-' || v === '>') {
      let out = ''
      for (const line of dedented) {
        if (line === '') out += '\n'
        else out += (out === '' || out.endsWith('\n') || out.endsWith(' ') ? '' : ' ') + line.trim()
      }
      return { value: out.trim(), next: j }
    }
    if (v === '|-' || v === '|') return { value: dedented.join('\n').replace(/\n+$/, ''), next: j }
    if (v === '') return { value: '', next: i + 1 }
  }
  return { value: stripQuotes(v), next: i + 1 }
}

/** 解析 feed 文本为对象（字段名与 YAML 一致，值为字符串/数字/数组）。 */
export function parseFeedText(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
  const result = {}
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line.trim() === '' || line.trim().startsWith('#') || indentOf(line) > 0) {
      i += 1
      continue
    }
    const m = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(line)
    if (!m) {
      i += 1
      continue
    }
    const key = m[1]
    const inline = m[2]
    if (key === 'files') {
      // 列表的映射项：- url: ... 后跟缩进更深的 sha512:/size:
      const entries = []
      let current = null
      let j = i + 1
      while (j < lines.length) {
        const l = lines[j]
        if (l.trim() === '') {
          j += 1
          continue
        }
        if (indentOf(l) === 0) break
        const item = /^(\s*)-\s+(.*)$/.exec(l)
        if (item) {
          current = {}
          entries.push(current)
          const rest = item[2]
          const kv = /^([A-Za-z0-9_]+):\s*(.*)$/.exec(rest)
          if (kv) {
            // 映射键「- url」的实际缩进是列表缩进 + 2（"- " 两个字符），
            // 块标量的内容必须比键缩进更深，否则会把后面的 sha512:/size: 行吞进 url。
            const r = readScalar(lines, j, kv[2], item[1].length + 2)
            current[kv[1]] = r.value
            j = r.next
            continue
          }
          j += 1
          continue
        }
        const kv = /^(\s*)([A-Za-z0-9_]+):\s*(.*)$/.exec(l)
        if (kv && current !== null) {
          const r = readScalar(lines, j, kv[3], kv[1].length)
          current[kv[2]] = r.value
          j = r.next
          continue
        }
        j += 1
      }
      result.files = entries
      i = j
      continue
    }
    const r = readScalar(lines, i, inline, 0)
    result[key] = r.value
    i = r.next
  }
  return result
}

/** 校验并规范化 feed 对象（类型、必填项）。解析失败抛 Error。 */
export function normalizeFeed(raw) {
  if (raw === null || typeof raw !== 'object') throw new Error('feed 内容不是对象')
  const version = normalizeVersion(raw.version)
  if (!isValidVersion(version)) throw new Error(`feed.version 无效：${String(raw.version)}`)
  const first = Array.isArray(raw.files) && raw.files.length > 0 ? raw.files[0] : {}
  const url = String(raw.path ?? first.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) throw new Error(`feed 缺少合法的安装包下载地址：${JSON.stringify(url)}`)
  const sha512 = String(raw.sha512 ?? first.sha512 ?? '').trim()
  if (sha512 === '') throw new Error('feed 缺少 sha512')
  const sizeRaw = raw.size ?? first.size
  const size = Number(sizeRaw)
  if (!Number.isFinite(size) || size <= 0 || !Number.isInteger(size)) throw new Error(`feed.size 无效：${String(sizeRaw)}`)
  let stagingPercentage = null
  const sp = raw.stagingPercentage
  if (sp !== undefined && sp !== null && String(sp).trim() !== '') {
    const n = Number(sp)
    if (Number.isFinite(n)) stagingPercentage = n
  }
  const releaseDate = raw.releaseDate === undefined || raw.releaseDate === null ? null : String(raw.releaseDate).trim() || null
  return { version, url, sha512, size, releaseDate, stagingPercentage }
}

/** 解析 + 规范化。 */
export function parseFeed(text) {
  const feed = normalizeFeed(parseFeedText(text))
  return { ...feed, rawText: String(text) }
}

/**
 * 是否允许「自动」安装：只有 feed 明确是 100%（或没有 stagingPercentage 字段，
 * 视为全量）时才算全量。字段缺失按 electron-updater 语义等于全量。
 */
export function isFullyRolledOut(feed) {
  if (feed === null || feed === undefined) return false
  if (feed.stagingPercentage === null || feed.stagingPercentage === undefined) return true
  return Number(feed.stagingPercentage) >= 100
}

/** 拉取 feed 文本（不走缓存）。超时/网络错误抛 Error。 */
export async function fetchFeedText(url, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 30_000
  const signal = options.signal ?? AbortSignal.timeout(timeoutMs)
  const response = await fetch(url, {
    cache: 'no-store',
    redirect: 'follow',
    signal,
    headers: { accept: 'text/yaml, text/plain, */*', 'user-agent': 'dsh-auto-upgrade/1.1.0' },
  })
  if (!response.ok) throw new Error(`拉取 feed 失败：HTTP ${response.status} ${response.statusText ?? ''}`.trim())
  return await response.text()
}

/** 拉取并解析 feed。 */
export async function fetchFeed(url, options = {}) {
  const text = await fetchFeedText(url, options)
  return parseFeed(text)
}
