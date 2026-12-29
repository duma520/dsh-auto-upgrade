/**
 * 轻量 semver 比较（只做版本先后判断，不处理范围）。
 *
 * 需要支持预发布号：DSH 近期全是 0.3.0-rc.N 这种版本，rc.4 → rc.10 必须按数字比较
 * （字符串比较会把 rc.10 判成小于 rc.4）。
 */

const VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

export function parseVersion(input) {
  const m = VERSION_RE.exec(String(input ?? '').trim())
  if (!m) return null
  const prerelease = m[4] === undefined ? [] : m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease }
}

export function isValidVersion(input) {
  return parseVersion(input) !== null
}

function compareIdentifiers(a, b) {
  const aNum = typeof a === 'number'
  const bNum = typeof b === 'number'
  if (aNum && bNum) return a === b ? 0 : a < b ? -1 : 1
  if (aNum) return -1
  if (bNum) return 1
  if (a === b) return 0
  return a < b ? -1 : 1
}

/** a > b 返回 1；a < b 返回 -1；相等 0；无法解析抛错。 */
export function compareVersions(a, b) {
  const pa = parseVersion(a)
  const pb = parseVersion(b)
  if (pa === null) throw new Error(`无效版本号：${String(a)}`)
  if (pb === null) throw new Error(`无效版本号：${String(b)}`)
  for (const key of ['major', 'minor', 'patch']) {
    if (pa[key] !== pb[key]) return pa[key] > pb[key] ? 1 : -1
  }
  const aPre = pa.prerelease
  const bPre = pb.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1 // 正式版 > 预发布
  if (bPre.length === 0) return -1
  const n = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < n; i += 1) {
    if (i >= aPre.length) return -1 // 短的预发布更小（1.0.0-rc < 1.0.0-rc.1）
    if (i >= bPre.length) return 1
    const c = compareIdentifiers(aPre[i], bPre[i])
    if (c !== 0) return c
  }
  return 0
}

/**
 * candidate 是否比 current 新。
 *
 * 无法解析任一版本时保守返回 false（不能因为版本串读不懂就当有新版本去自动装）。
 */
export function isNewer(candidate, current) {
  try {
    return compareVersions(candidate, current) > 0
  } catch {
    return false
  }
}
