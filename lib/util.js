/**
 * dsh-auto-upgrade — 通用小工具：睡眠、可中断等待、子进程执行（逐行回调）。
 */

import { spawn } from 'node:child_process'

export function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, Math.max(0, ms))
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/** 两位补零。 */
function pad2(n) {
  return String(n).padStart(2, '0')
}

/** 本地时间戳：用于日志行前缀。 */
export function clockNow(date = new Date()) {
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
}

/** 文件名安全的时间戳：YYYYMMDD-HHMMSS。 */
export function stampCompact(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
}

/** 安装包文件名：优先取 URL 最后一段，否则按约定拼。 */
export function installerFileName(feed) {
  try {
    const u = new URL(feed.url)
    const base = decodeURIComponent(u.pathname.split('/').pop() || '')
    if (base.toLowerCase().endsWith('.exe')) return base
  } catch {
    // ignore
  }
  return `deepseek-harness-${feed.version}-win-x64.exe`
}

/**
 * 执行一个命令并逐行回调输出。永不因 spawn 错误抛出，统一返回结果对象。
 * 结果：{ code, signal, timedOut, aborted, error, output }。
 */
export function runCommand(command, args, options = {}) {
  const { cwd, env, timeoutMs, onLine, signal, maxOutputChars = 200_000 } = options
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(command, args, {
        cwd,
        env: env === undefined ? process.env : { ...process.env, ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: null, signal: null, timedOut: false, aborted: false, error: String(error?.message ?? error), output: '' })
      return
    }
    let output = ''
    let finished = false
    let timedOut = false
    let aborted = false
    const timers = []
    const finish = (payload) => {
      if (finished) return
      finished = true
      for (const t of timers) clearTimeout(t)
      signal?.removeEventListener?.('abort', onAbort)
      resolve({ ...payload, timedOut, aborted, output })
    }
    const feed = (chunk) => {
      const text = chunk.toString('utf8')
      if (output.length < maxOutputChars) output += text
      if (typeof onLine === 'function') {
        for (const raw of text.split(/\r?\n/)) {
          const line = raw.trimEnd()
          if (line.trim() !== '') {
            try {
              onLine(line)
            } catch {
              // 回调异常不影响子进程收尾
            }
          }
        }
      }
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', (error) => finish({ code: null, signal: null, error: String(error?.message ?? error) }))
    child.on('close', (code, sig) => finish({ code, signal: sig, error: null }))
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timers.push(setTimeout(() => {
        timedOut = true
        try { child.kill() } catch { /* ignore */ }
      }, timeoutMs))
    }
    const onAbort = () => {
      aborted = true
      try { child.kill() } catch { /* ignore */ }
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}
