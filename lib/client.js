/**
 * dsh-auto-upgrade — 客户端半身（中文界面，零构建 ModuleLoader bundle）。
 *
 * 界面只做三件事：展示阶段机状态（含进度条与日志）、给按钮（检查并升级 / 取消 / 回滚）、
 * 给设置项（改一个就立刻 POST 保存，没有「保存」按钮）。
 * 轮询 /info 拿状态；DSH 重启期间请求会失败，界面会显示「连接中断」并在恢复后自动续上。
 */

window.__ModuleLoader__.load({
  id: '@duma520/dsh-auto-upgrade',
  factory: require => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useRef, useState } = React

    const API_BASE = '/@duma520/dsh-auto-upgrade/api'
    const SECTION_ID = 'dsh-auto-upgrade'
    const POLL_MS = 1500

    const STYLE_ID = 'dsh-auto-upgrade-style'
    const ensureStyle = () => {
      if (typeof document === 'undefined') return
      if (document.getElementById(STYLE_ID)) return
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = '@keyframes dshau-stripes{from{background-position:0 0}to{background-position:28px 0}}@keyframes dshau-pulse{0%,100%{opacity:.55}50%{opacity:1}}'
      document.head.appendChild(style)
    }

    const call = async (path, init) => {
      try {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 15000)
        let response
        try {
          response = await fetch(API_BASE + path, {
            signal: controller.signal,
            headers: { accept: 'application/json', ...(init && init.body ? { 'content-type': 'application/json' } : {}) },
            ...init,
          })
        } finally {
          clearTimeout(timer)
        }
        const text = await response.text()
        if (text.trim() === '') return { ok: false, offline: true, error: `空响应（HTTP ${response.status}）` }
        try {
          const parsed = JSON.parse(text)
          return parsed
        } catch {
          return { ok: false, error: `响应不是 JSON：${text.slice(0, 200)}` }
        }
      } catch (error) {
        return { ok: false, offline: true, error: String(error && error.message ? error.message : error) }
      }
    }

    const fmtBytes = (n) => {
      const v = Number(n)
      if (!Number.isFinite(v) || v <= 0) return '未知'
      if (v >= 1048576) return `${(v / 1048576).toFixed(1)} MB`
      if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`
      return `${v} B`
    }

    const fmtTime = (iso) => {
      if (!iso) return '—'
      try {
        const d = new Date(iso)
        const p = (x) => String(x).padStart(2, '0')
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
      } catch {
        return String(iso)
      }
    }

    const muted = { fontSize: '12px', opacity: 0.72, lineHeight: 1.55 }
    const box = { border: '1px solid rgba(127,127,127,0.3)', padding: '10px 12px', marginBottom: '10px' }
    const btn = (disabled) => ({
      padding: '4px 12px',
      fontSize: '13px',
      cursor: disabled ? 'not-allowed' : 'pointer',
      opacity: disabled ? 0.5 : 1,
      border: '1px solid rgba(127,127,127,0.45)',
      background: 'transparent',
      color: 'inherit',
      borderRadius: '4px',
    })

    const field = (title, desc, control) => h('div', { style: { margin: '0 0 10px' } },
      h('div', { style: { fontSize: '12px', fontWeight: 600, marginBottom: '2px' } }, title),
      h('div', { style: { ...muted, marginBottom: '4px' } }, desc),
      control,
    )

    const checkInput = (checked, onChange, disabled) => h('input', {
      type: 'checkbox',
      checked: checked === true,
      disabled: disabled === true,
      onChange: event => onChange(event.target.checked),
      style: { width: 'auto', margin: 0, verticalAlign: 'middle' },
    })

    const textInput = (value, onCommit, placeholder, disabled) => h('input', {
      type: 'text',
      defaultValue: value == null ? '' : String(value),
      placeholder: placeholder || '',
      disabled: disabled === true,
      onBlur: event => { if (event.target.value !== String(value ?? '')) onCommit(event.target.value) },
      onKeyDown: event => { if (event.key === 'Enter') event.target.blur() },
      style: { width: '100%', boxSizing: 'border-box', padding: '4px 6px', fontSize: '12px', background: 'transparent', color: 'inherit', border: '1px solid rgba(127,127,127,0.4)', borderRadius: '4px' },
    })

    const numInput = (value, onCommit, min, max, disabled) => h('input', {
      type: 'number',
      defaultValue: value == null ? '' : String(value),
      min,
      max,
      step: 'any',
      disabled: disabled === true,
      onBlur: event => {
        const n = Number(event.target.value)
        if (Number.isFinite(n) && n !== Number(value)) onCommit(n)
        else event.target.value = value == null ? '' : String(value)
      },
      onKeyDown: event => { if (event.key === 'Enter') event.target.blur() },
      style: { width: '120px', padding: '4px 6px', fontSize: '12px', background: 'transparent', color: 'inherit', border: '1px solid rgba(127,127,127,0.4)', borderRadius: '4px' },
    })

    function AutoUpgradePanel(props) {
      const compact = props && props.compact === true
      const [info, setInfo] = useState(null)
      const [offline, setOffline] = useState(false)
      const [notice, setNotice] = useState('')
      const [saving, setSaving] = useState(false)
      const [pendingPatch, setPendingPatch] = useState(null)
      const alive = useRef(true)
      const polling = useRef(false)

      const refresh = useCallback(async () => {
        if (polling.current) return
        polling.current = true
        try {
          const r = await call('/info')
          if (!alive.current) return
          if (r && r.ok && r.info) {
            setInfo(r.info)
            setOffline(false)
          } else {
            setOffline(true)
          }
        } finally {
          polling.current = false
        }
      }, [])

      useEffect(() => {
        alive.current = true
        ensureStyle()
        refresh()
        const timer = setInterval(refresh, POLL_MS)
        return () => {
          alive.current = false
          clearInterval(timer)
        }
      }, [refresh])

      const saveConfig = useCallback(async (patch) => {
        // 乐观更新：先把新值写入本地 info.config，再 POST；失败时提示并等下一次轮询纠正。
        setInfo(prev => prev ? { ...prev, config: { ...prev.config, ...patch } } : prev)
        setSaving(true)
        setPendingPatch(patch)
        try {
          const r = await call('/config', { method: 'POST', body: JSON.stringify({ patch }) })
          if (r && r.ok) {
            setNotice('设置已保存')
            if (r.config) setInfo(prev => prev ? { ...prev, config: r.config } : prev)
          } else if (r && r.offline) {
            setNotice('连接中断，设置可能未保存；恢复后请再改一次')
          } else {
            setNotice(`保存被拒绝：${(r && r.errors && r.errors.join('；')) || (r && r.error) || '未知原因'}`)
            refresh()
          }
        } finally {
          setSaving(false)
          setPendingPatch(null)
        }
      }, [refresh])

      const action = useCallback(async (path) => {
        const r = await call(path, { method: 'POST', body: '{}' })
        if (r && r.ok) setNotice(r.message || '已提交，正在处理…')
        else if (r && r.offline) setNotice('连接中断（DSH 可能正在重启），稍后会自动续上')
        else setNotice((r && (r.message || r.error)) || '操作失败')
        refresh()
      }, [refresh])

      if (!info) {
        return h('div', { style: { padding: '4px 0' } },
          h('div', { style: { fontSize: '13px', fontWeight: 600, marginBottom: '6px' } }, 'DSH 自动升级'),
          h('div', { style: muted }, offline ? '无法连接插件后端（DSH 可能正在重启），正在重试…' : '正在读取升级状态…'),
        )
      }

      const stage = info.stage || 'idle'
      const percent = Math.max(0, Math.min(100, Number(info.percent) || 0))
      const indeterminate = info.indeterminate === true
      const activeStages = ['checking', 'waiting-idle', 'downloading', 'verifying', 'backing-up', 'installing', 'awaiting-stage-b', 'post-upgrade', 'rolling-back']
      const isActive = activeStages.includes(stage)
      const canCancel = ['waiting-idle', 'downloading', 'verifying', 'backing-up'].includes(stage)
      const cfg = info.config || {}
      const pending = info.pending
      const canRollback = !isActive && pending && pending.backupDir && pending.desktopBackupDir && (pending.status === 'done' || pending.status === 'failed') && pending.fromVersion && info.currentVersion && pending.fromVersion !== info.currentVersion
      const lastResult = info.lastResult
      const logs = (info.logs || []).slice(-80)

      const stageLabel = {
        idle: '空闲', checking: '检查中', 'up-to-date': '已是最新', 'update-available': '有可用更新（等待手动升级）',
        'update-available-staged': '新版本灰度中（不自动升级）', 'waiting-idle': '等待会话空闲', downloading: '下载中',
        verifying: '校验中', 'backing-up': '备份中', installing: '安装中', 'awaiting-stage-b': '等待收尾',
        'post-upgrade': '收尾升级中', done: '升级完成', failed: '失败', cancelled: '已取消', 'rolling-back': '回滚中',
      }[stage] || stage

      return h('div', { style: { padding: '2px 0', minWidth: 0, maxWidth: '100%' } },
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '10px', marginBottom: '8px' } },
          h('div', { style: { fontSize: '14px', fontWeight: 700 } }, 'DSH 自动升级'),
          h('span', { style: muted }, `插件 v${info.version || '?'}`),
          h('span', { style: muted }, `当前桌面端：${info.currentVersion || '未读取到'}`),
          info.latest ? h('span', { style: muted }, `feed 最新：${info.latest.version}`) : null,
        ),

        offline ? h('div', { style: { ...box, fontSize: '12px' } }, '连接中断：DSH 可能正在重启（安装阶段属正常现象）。界面会自动重试并显示新版本启动后的收尾进度。') : null,

        h('div', { style: box },
          h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap', marginBottom: '6px' } },
            h('span', { style: { fontSize: '13px', fontWeight: 600 } }, `${stageLabel}`),
            h('span', { style: muted }, indeterminate ? '进行中…' : `${percent}%`),
          ),
          h('div', {
            role: 'progressbar',
            'aria-valuemin': 0,
            'aria-valuemax': 100,
            'aria-valuenow': indeterminate ? undefined : percent,
            style: { height: '10px', width: '100%', border: '1px solid rgba(127,127,127,0.4)', borderRadius: '5px', overflow: 'hidden', boxSizing: 'border-box' },
          }, h('div', {
            style: {
              height: '100%',
              width: indeterminate ? '100%' : `${percent}%`,
              transition: 'width 0.4s ease',
              background: indeterminate
                ? 'repeating-linear-gradient(45deg, rgba(127,127,127,0.55) 0 10px, rgba(127,127,127,0.2) 10px 20px)'
                : 'rgba(127,127,127,0.55)',
              backgroundSize: indeterminate ? '28px 28px' : undefined,
              animation: indeterminate ? 'dshau-stripes 1s linear infinite' : undefined,
            },
          })),
          h('div', { style: { fontSize: '12px', marginTop: '6px', lineHeight: 1.55 } }, info.message || '—'),
          h('div', { style: { ...muted, marginTop: '4px' } }, `状态更新于 ${fmtTime(info.updatedAt)}`),
          notice ? h('div', { style: { fontSize: '12px', marginTop: '6px' } }, notice) : null,
          saving ? h('div', { style: { ...muted, marginTop: '4px' } }, '正在保存设置…') : null,
        ),

        h('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '10px' } },
          h('button', { type: 'button', disabled: isActive, style: btn(isActive), onClick: () => action('/check') }, '检查并升级'),
          canCancel ? h('button', { type: 'button', style: btn(false), onClick: () => action('/cancel') }, '取消') : null,
          canRollback ? h('button', { type: 'button', style: btn(false), onClick: () => action('/rollback') }, `回滚到 ${pending.fromVersion}`) : null,
        ),
        h('div', { style: { ...muted, marginBottom: '10px' } },
          '规则：自动安装只在 feed 全量（stagingPercentage ≥ 100 或未设置）时触发；新版本处于灰度时只提示不安装。手动点击「检查并升级」不受灰度限制，且会先确认会话空闲（仅自动流程强制等待）。升级会重启 DSH，重启后自动继续升级全局 CLI 与官方插件。'),

        lastResult ? h('div', { style: { ...box, fontSize: '12px', lineHeight: 1.6 } },
          h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, lastResult.ok === false ? (lastResult.rolledBack ? '上次升级已回滚' : '最近一次结果：失败') : '最近一次结果'),
          lastResult.fromVersion || lastResult.targetVersion
            ? h('div', null, `${lastResult.fromVersion ?? '?'} → ${lastResult.targetVersion ?? '?'}${lastResult.at ? `（${fmtTime(lastResult.at)}）` : ''}`)
            : null,
          lastResult.error ? h('div', null, `原因：${lastResult.error}`) : null,
          lastResult.errors && lastResult.errors.length ? h('div', null, `失败项：${lastResult.errors.join('；')}`) : null,
          lastResult.checks && lastResult.checks.length ? h('div', { style: { marginTop: '4px' } },
            ...lastResult.checks.map((c, i) => h('div', { key: i }, `${c.ok ? '✓' : '✗'} ${c.name}：${Array.isArray(c.actual) ? c.actual.join('、') : (c.actual ?? '未取得')}`)),
          ) : null,
          pending && pending.backupDir ? h('div', { style: { ...muted, marginTop: '4px', wordBreak: 'break-all' } }, `备份目录：${pending.backupDir}`) : null,
        ) : null,

        pending && pending.status === 'done' && pending.result && pending.result.ok
          ? h('div', { style: { ...box, fontSize: '12px', lineHeight: 1.6 } },
            h('div', { style: { fontWeight: 600, marginBottom: '4px' } }, `已完成自动升级：${pending.fromVersion} → ${pending.targetVersion}`),
            ...(pending.result.checks || []).map((c, i) => h('div', { key: i }, `${c.ok ? '✓' : '✗'} ${c.name}：${Array.isArray(c.actual) ? c.actual.join('、') : (c.actual ?? '未取得')}`)),
            pending.backupDir ? h('div', { style: { ...muted, marginTop: '4px', wordBreak: 'break-all' } }, `升级前备份：${pending.backupDir}`) : null,
          ) : null,

        info.idle ? h('div', { style: { ...muted, marginBottom: '8px' } },
          info.idle.available === false
            ? `会话探测：不可用（${info.idle.reason || 'agents 服务不存在'}）`
            : `会话探测：共 ${info.idle.total ?? 0} 个，运行中 ${(info.idle.busy || []).length} 个（${fmtTime(info.idle.at)}）`,
        ) : null,

        h('details', { open: !compact, style: { marginBottom: '8px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600, marginBottom: '8px' } }, '升级设置（修改即自动保存）'),
          field('启用自动检查', '关闭后不再定时检查更新，手动按钮仍可用。', checkInput(cfg.enabled, v => saveConfig({ enabled: v }))),
          field('发现新版自动安装并重启（默认开）', '只在 feed 全量时生效；关闭后只提示有新版，由你点击按钮升级。', checkInput(cfg.autoInstall, v => saveConfig({ autoInstall: v }))),
          field('自动安装前等待会话空闲', '有会话正在跑回合时不自动安装，等它们结束；探测不到会话状态或超时时转手动，不会冒险重启。', checkInput(cfg.autoInstallWaitIdle, v => saveConfig({ autoInstallWaitIdle: v }))),
          field('等待空闲最长（分钟）', '超时后放弃本轮自动安装，下次定时检查会再试。', numInput(cfg.maxIdleWaitMinutes, v => saveConfig({ maxIdleWaitMinutes: v }), 1, 1440)),
          field('同步升级全局 CLI', '安装完桌面端后执行 npm install -g @deepseek-ai/dsh@同版本。', checkInput(cfg.includeCli, v => saveConfig({ includeCli: v }))),
          field('同步升级官方插件', '把 profile 中 @deepseek-ai/* 依赖升到同一版本（使用桌面端自带 pnpm）。', checkInput(cfg.includeOfficialPlugins, v => saveConfig({ includeOfficialPlugins: v }))),
          field('定时检查间隔（小时）', '范围 0.5 ~ 168。', numInput(cfg.checkIntervalHours, v => saveConfig({ checkIntervalHours: v }), 0.5, 168)),
          field('首次检查延迟（秒）', '插件加载后等多久做第一次检查，给启动让路。', numInput(cfg.firstCheckDelaySeconds, v => saveConfig({ firstCheckDelaySeconds: v }), 5, 3600)),
          field('桌面端安装目录', '主程序 DeepSeek Harness.exe 所在目录。', textInput(cfg.installDir, v => saveConfig({ installDir: v }))),
          field('备份根目录', '每次升级在此新建 dsh-auto-upgrade-<版本>-<时间> 目录（整目录桌面端备份 + profile 快照）。', textInput(cfg.backupRoot, v => saveConfig({ backupRoot: v }))),
          field('保留最近安装包个数', '下载目录里更早的安装包会被清理（至少保留 1 个）。', numInput(cfg.keepDownloads, v => saveConfig({ keepDownloads: v }), 1, 10)),
          field('升级后追加迭代记录', '成功后向 ~/.dsh/软件升级迭代记录.md 追加一条自动生成的记录。', checkInput(cfg.appendIterationRecord, v => saveConfig({ appendIterationRecord: v }))),
          field('为既有插件登记版本豁免', '只对 compatibility.json 里已包含旧版本的键追加新版本，不新增键。', checkInput(cfg.writeExemptions, v => saveConfig({ writeExemptions: v }))),
          h('div', { style: muted },
            `数据目录：${info.paths.dataDir}；设置文件：${info.paths.dataDir}\\config.json；profile：${info.paths.profileDir}`),
        ),

        h('details', { style: { marginBottom: '4px' } },
          h('summary', { style: { cursor: 'pointer', fontSize: '13px', fontWeight: 600, marginBottom: '6px' } }, `运行日志（最近 ${logs.length} 行）`),
          h('pre', {
            style: {
              margin: 0, padding: '8px', maxHeight: '260px', overflow: 'auto', fontSize: '11px', lineHeight: 1.5,
              whiteSpace: 'pre-wrap', wordBreak: 'break-all', border: '1px solid rgba(127,127,127,0.35)',
            },
          }, logs.length ? logs.join('\n') : '（暂无日志）'),
        ),

        compact ? null : h('div', { style: { ...muted, marginTop: '8px' } },
          `最近检查：${fmtTime(info.check && info.check.lastAt)}${info.check && info.check.lastOk === false ? `（失败：${info.check.error || '未知'}）` : ''}`),
      )
    }

    function apply(ctx) {
      ctx.effect(() => ctx.slots.inject('settings.section', () => {
        return ctx.slots.register({ name: 'settings.section', id: SECTION_ID, order: 42, label: () => 'DSH 自动升级' },
          () => h(AutoUpgradePanel, { compact: false, ctx }))
      }), 'dsh-auto-upgrade: 设置分区')

      ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => {
        return ctx.slots.register({ name: 'plugins.bundle.config', key: '@duma520/dsh-auto-upgrade' },
          () => h(AutoUpgradePanel, { compact: true, ctx }))
      }), 'dsh-auto-upgrade: 插件详情页配置区')
    }

    module.exports.apply = apply
    module.exports.inject = ['slots']
    module.exports.name = '@duma520/dsh-auto-upgrade'
    return module.exports
  },
})
