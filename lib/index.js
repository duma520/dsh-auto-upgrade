/**
 * dsh-auto-upgrade — 服务端入口。
 *
 * 职责：
 *   1. 首次加载把默认配置落盘（~/.dsh/dsh-auto-upgrade/config.json）；
 *   2. 创建 Store 与 Engine，启动阶段机（启动恢复：有待续跑的阶段 B 就续跑；否则按配置定时检查）；
 *   3. 注册 /@duma520/dsh-auto-upgrade/api/* 路由给界面；
 *   4. 注册一个工具让 AI 也能查状态 / 触发检查。
 */

import Schema from '@deepseek-ai/schemastery'
import { API_PREFIX, paths, desktopProfileDir } from './constants.js'
import { loadConfig, seedConfig, defaultConfig } from './config.js'
import { Store } from './state.js'
import { Engine } from './pipeline.js'
import { createSessionWatcher } from './session-watch.js'

export const name = '@duma520/dsh-auto-upgrade'
export const inject = ['webServer', 'tools']

/** 与 defaultConfig() 同构的 schema（供宿主展示配置项）。 */
export const Config = Schema.object({
  enabled: Schema.boolean().default(true).description('总开关：关闭后不做定时检查。'),
  autoInstall: Schema.boolean().default(true).description('发现新版自动安装并重启。关闭后只提示，由用户点击按钮升级。'),
  includeCli: Schema.boolean().default(true).description('升级桌面端后同步升级全局 CLI（npm install -g @deepseek-ai/dsh@版本）。'),
  includeOfficialPlugins: Schema.boolean().default(true).description('升级桌面端后同步升级 profile 里的官方插件（@deepseek-ai/*）。'),
  checkIntervalHours: Schema.number().default(6).description('定时检查间隔（小时，0.5~168）。'),
  firstCheckDelaySeconds: Schema.number().default(25).description('插件加载后延迟多少秒做第一次检查。'),
  autoInstallWaitIdle: Schema.boolean().default(true).description('自动安装前等待所有会话空闲，不打断进行中的回合。'),
  idlePollSeconds: Schema.number().default(10).description('等待空闲时的探测间隔（秒）。'),
  maxIdleWaitMinutes: Schema.number().default(30).description('等空闲的最长时间（分钟）；超时放弃本轮，下次再试。'),
  feedUrl: Schema.string().default('https://download.deepseek.com/dsh-desk/feeds/win-x64/stable.yml').description('官方更新 feed 地址。'),
  installDir: Schema.string().default('G:\\DeepSeek Harness').description('桌面端安装目录。'),
  backupRoot: Schema.string().default('G:\\DSH\\backup').description('升级备份根目录。'),
  signerMustContain: Schema.string().default('DeepSeek').description('安装包数字签名主体必须包含的字符串。'),
  appendIterationRecord: Schema.boolean().default(true).description('升级完成后向 ~/.dsh/软件升级迭代记录.md 追加记录。'),
  writeExemptions: Schema.boolean().default(true).description('为既有兼容性豁免键追加新版本（不新增键）。'),
  keepDownloads: Schema.number().default(2).description('保留最近几个安装包。'),
  npmPath: Schema.string().default('').description('npm.cmd 路径；留空自动探测。'),
})

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(Buffer.from(chunk))
  const raw = Buffer.concat(chunks).toString('utf8')
  if (raw.trim() === '') return {}
  try { return JSON.parse(raw) } catch { return null }
}

export function createRuntime(ctx) {
  const p = paths()
  const store = new Store()
  const config = loadConfig(p.config)
  const engine = new Engine({ store, config, profileDir: desktopProfileDir() })
  const watcher = createSessionWatcher(ctx)
  engine.setProbe(() => watcher.probe())
  return { store, engine }
}

export function apply(ctx, patch) {
  // 配置首次落地：以后一切读写都走 ~/.dsh/dsh-auto-upgrade/config.json（改设置即落盘）。
  try {
    seedConfig(paths().config, patch)
  } catch (e) {
    process.stderr.write(`[dsh-auto-upgrade] 初始化配置失败：${String(e?.message ?? e)}\n`)
  }
  const { store, engine } = createRuntime(ctx)
  // 让工具/调试能拿到同一实例（ctx.set 不存在或签名不符都不应拖住插件加载）。
  try { ctx.set?.('dsh-auto-upgrade', { engine, store }) } catch { /* ignore */ }
  engine.start()

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: API_PREFIX,
    handler: async (req, res) => {
      const url = String(req.url ?? '')
      const sub = url.startsWith(API_PREFIX) ? url.slice(API_PREFIX.length) : url
      const route = sub.split('?')[0].replace(/\/+$/, '') || '/'
      const method = String(req.method ?? 'GET').toUpperCase()
      try {
        if (route === '/info' && method === 'GET') {
          return sendJson(res, 200, { ok: true, info: engine.info() })
        }
        if (route === '/check' && method === 'POST') {
          const body = await readJsonBody(req)
          if (body === null) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
          if (engine._running) return sendJson(res, 409, { ok: false, error: '已有升级流程在进行中' })
          // 后台执行，HTTP 立即返回；界面通过轮询 /info 看进度。
          engine.checkForUpdate({ trigger: 'manual' }).catch((e) => store.log(`手动检查异常：${String(e?.message ?? e)}`))
          return sendJson(res, 200, { ok: true, started: true })
        }
        if (route === '/cancel' && method === 'POST') {
          return sendJson(res, 200, engine.cancel())
        }
        if (route === '/rollback' && method === 'POST') {
          const r = await engine.rollback()
          return sendJson(res, r.ok ? 200 : 409, r)
        }
        if (route === '/config' && method === 'POST') {
          const body = await readJsonBody(req)
          if (body === null) return sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
          const patchBody = body.patch !== null && typeof body.patch === 'object' ? body.patch : body
          const result = engine.updateConfig(patchBody)
          return sendJson(res, result.ok ? 200 : 400, { ok: result.ok, config: result.config, errors: result.errors })
        }
        return sendJson(res, 404, { ok: false, error: `未知接口 ${route}` })
      } catch (error) {
        return sendJson(res, 500, { ok: false, error: String(error?.message ?? error) })
      }
    },
  }), 'dsh-auto-upgrade: API 路由')

  ctx.effect(() => ctx.tools.register({
    name: 'dsh_auto_upgrade',
    description: '查看或操作 DSH 自动升级插件。升级流程会重启 DSH：安装包校验通过 → 备份 → 安装 → 重启 → 升级全局 CLI 与官方插件。action: status（查状态）/ check（手动检查并升级，发现新版即安装重启）/ cancel（取消下载或等待）/ rollback（回滚到上次升级前）/ set_config（改配置，patch 为对象）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'check', 'cancel', 'rollback', 'set_config'], description: '要执行的动作。' },
        patch: { type: 'object', description: 'set_config 时的配置补丁，例如 {"autoInstall": false}。', additionalProperties: true },
      },
      additionalProperties: false,
      required: ['action'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      const action = String(args?.action ?? 'status')
      if (action === 'status') {
        const info = engine.info()
        const pub = { ...info }
        delete pub.logs
        pub.recentLogs = (info.logs || []).slice(-8)
        return JSON.stringify(pub, null, 2)
      }
      if (action === 'check') {
        if (engine._running) return '已有升级流程在进行中，请稍后再试或先 cancel。'
        const r = await engine.checkForUpdate({ trigger: 'manual' })
        if (r.status === 'installing') return `已启动安装 worker（PID ${r.pid}），DSH 将自动重启并升级到 ${r.targetVersion}。重启后阶段 B 会自动续跑（升级全局 CLI 与官方插件）。`
        return `检查结果：${JSON.stringify(r)}`
      }
      if (action === 'cancel') return JSON.stringify(engine.cancel())
      if (action === 'rollback') return JSON.stringify(await engine.rollback())
      if (action === 'set_config') {
        const patch = args?.patch
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) return 'set_config 需要提供 patch 对象。'
        return JSON.stringify(engine.updateConfig(patch))
      }
      return `未知 action：${action}`
    },
  }), 'dsh-auto-upgrade: 工具')
}
