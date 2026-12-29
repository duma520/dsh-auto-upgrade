/**
 * dsh-auto-upgrade — 安装包下载（流式写盘 + 进度回调 + 可取消）。
 */

import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { PLUGIN_VERSION } from './constants.js'

export class DownloadError extends Error {
  constructor(message, code) {
    super(message)
    this.name = 'DownloadError'
    this.code = code || 'DOWNLOAD_FAILED'
  }
}

/**
 * 下载 url 到 dest。先写 dest.part，完成后原子改名为 dest。
 * @param {string} url
 * @param {string} dest
 * @param {{onProgress?: (received:number,total:number|null)=>void, signal?: AbortSignal, timeoutMs?: number}} options
 * @returns {Promise<{file:string,size:number,total:number|null}>}
 */
export async function downloadFile(url, dest, options = {}) {
  const { onProgress, signal, timeoutMs = 30 * 60 * 1000 } = options
  mkdirSync(dirname(dest), { recursive: true })
  const tmp = `${dest}.part`
  try { rmSync(tmp, { force: true }) } catch { /* ignore */ }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)
  const onAbort = () => controller.abort()
  if (signal) {
    if (signal.aborted) { clearTimeout(timer); throw new DownloadError('已取消下载', 'ABORTED') }
    signal.addEventListener('abort', onAbort, { once: true })
  }

  let writeStream
  try {
    let res
    try {
      res = await fetch(url, {
        signal: controller.signal,
        redirect: 'follow',
        headers: { 'user-agent': `dsh-auto-upgrade/${PLUGIN_VERSION}` },
      })
    } catch (e) {
      throw new DownloadError(`网络请求失败：${String(e?.message ?? e)}`, timedOut ? 'TIMEOUT' : (signal?.aborted ? 'ABORTED' : 'NETWORK'))
    }
    if (!res.ok) throw new DownloadError(`下载失败：HTTP ${res.status} ${res.statusText || ''}`.trim(), 'HTTP')
    if (!res.body) throw new DownloadError('下载失败：响应没有内容', 'EMPTY')
    const headerTotal = Number(res.headers.get('content-length'))
    const total = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : null
    let received = 0
    let lastReport = 0
    const counter = new Transform({
      transform(chunk, _enc, callback) {
        received += chunk.length
        const now = Date.now()
        if (typeof onProgress === 'function' && (now - lastReport > 500 || (total !== null && received >= total))) {
          lastReport = now
          try { onProgress(received, total) } catch { /* ignore */ }
        }
        callback(null, chunk)
      },
    })
    writeStream = createWriteStream(tmp)
    try {
      await pipeline(Readable.fromWeb(res.body), counter, writeStream)
    } catch (e) {
      throw new DownloadError(`下载中断：${String(e?.message ?? e)}`, timedOut ? 'TIMEOUT' : (signal?.aborted ? 'ABORTED' : 'STREAM'))
    }
    writeStream = null
    if (total !== null && received !== total) {
      throw new DownloadError(`下载不完整：收到 ${received} / ${total} 字节`, 'INCOMPLETE')
    }
    renameSync(tmp, dest)
    if (typeof onProgress === 'function') {
      try { onProgress(received, total ?? received) } catch { /* ignore */ }
    }
    return { file: dest, size: statSync(dest).size, total }
  } catch (e) {
    try { writeStream?.destroy() } catch { /* ignore */ }
    try { rmSync(tmp, { force: true }) } catch { /* ignore */ }
    if (e instanceof DownloadError) throw e
    throw new DownloadError(String(e?.message ?? e), 'DOWNLOAD_FAILED')
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onAbort)
  }
}

/** 清理下载目录里除了 keep 个最新文件之外的旧 .exe（按 mtime 倒序保留）。 */
export function cleanupOldDownloads(dir, keep = 2) {
  const removed = []
  try {
    if (!existsSync(dir)) return removed
    const files = readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith('.exe'))
      .map((f) => ({ f, path: join(dir, f), mtime: statSync(join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const item of files.slice(Math.max(1, keep))) {
      try { rmSync(item.path, { force: true }); removed.push(item.f) } catch { /* ignore */ }
    }
  } catch {
    // ignore
  }
  return removed
}
