/**
 * dsh-auto-upgrade — 会话空闲探测。
 *
 * 自动安装会停掉整个桌面端，因此只在「没有任何会话处于进行中的回合」时才动手。
 * 判断依据（与 dsh-restart 同源）：agents.list() 列出会话，agents.turnBoundaryOf(session)
 * 返回的 boundary.openTurnStartSeq 非空 = 正在跑回合。
 * agents 服务不存在或探测抛错时一律按「不空闲」处理——探测不到就不自动重启。
 */

export function createSessionWatcher(ctx) {
  function getAgents() {
    try {
      if (typeof ctx.get === 'function') return ctx.get('agents')
      if (ctx.agents) return ctx.agents
    } catch {
      // ignore
    }
    return undefined
  }

  /** 返回 { available, idle, busy: [{id, turnStartSeq}], total, reason? }。 */
  async function probe() {
    const agents = getAgents()
    if (!agents || typeof agents.list !== 'function' || typeof agents.turnBoundaryOf !== 'function') {
      return { available: false, idle: false, busy: [], total: null, reason: 'agents 服务不可用，无法判断会话是否空闲' }
    }
    let list
    try {
      list = await agents.list()
    } catch (e) {
      return { available: false, idle: false, busy: [], total: null, reason: `agents.list() 失败：${String(e?.message ?? e)}` }
    }
    if (list && typeof list[Symbol.iterator] === 'function') list = Array.from(list)
    else if (list && typeof list === 'object') {
      if (Array.isArray(list.sessions)) list = list.sessions
      else if (Array.isArray(list.items)) list = list.items
      else list = Object.values(list)
    } else list = []
    const busy = []
    let total = 0
    for (const item of list) {
      const session = item?.session ?? item
      if (!session) continue
      total += 1
      let boundary = null
      try {
        boundary = await agents.turnBoundaryOf(session)
      } catch {
        boundary = null
      }
      const seq = boundary?.openTurnStartSeq
      if (seq !== null && seq !== undefined) {
        busy.push({ id: session.id ?? item?.id ?? null, turnStartSeq: seq })
      }
    }
    return { available: true, idle: busy.length === 0, busy, total }
  }

  return { probe }
}
