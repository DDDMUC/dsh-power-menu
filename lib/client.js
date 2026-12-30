// dsh-power-menu — browser half (Windows).
// Floating top-right power button with pull-down menu (least destructive first):
//   刷新 — reload the renderer only (checks bundle revisions first)
//   重启 — end and relaunch the same executable
//   定时 — modal: N minutes later 关闭 / 重启 / 现在关闭稍后启动, or 等 AI 空闲
//   关闭 — end the whole desktop app (graceful host shutdown)
window.__ModuleLoader__.load({
  // Must match package name to avoid duplicate factory registration in DSH client-modules.
  id: '@dddmuc/dsh-power-menu-win',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const react = require('react')
    const h = react.createElement

    let createPortal = null
    try {
      createPortal = require('react-dom').createPortal
    } catch {
      createPortal = null
    }

    const inject = ['slots']

    const API_BASE = '/api/dsh-power-menu'
    const MAX_MINUTES = 1440
    const HEALTH_TIMEOUT_MS = 2000
    const HEALTH_STUCK_POLLS = 3
    const DRIFT_POLL_MS = 30000
    const CSS_ID = 'dsh-power-menu-css'
    const CSS = [
      '.dshpm-root{display:inline-flex;align-items:center;justify-content:center;-webkit-app-region:no-drag}',
      '.dshpm-root-floating{position:fixed;top:8px;right:168px;z-index:2147481000}',
      '.dshpm-trigger{position:relative;display:flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;border:none;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary,#5f5f66);cursor:pointer;-webkit-app-region:no-drag;transition:background .14s ease,color .14s ease}',
      '.dshpm-trigger:hover,.dshpm-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#1b1b20)}',
      '.dshpm-trigger:focus-visible{outline:2px solid var(--dsw-alias-state-focus,#4d6bfe);outline-offset:1px}',
      '.dshpm-chip{position:fixed;z-index:2147481000;display:inline-flex;align-items:center;gap:8px;height:28px;padding:0 6px 0 10px;border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));box-shadow:0 6px 18px rgba(0,0,0,.14);color:var(--dsw-alias-label-primary,#1b1b20);font-size:12px;line-height:1;white-space:nowrap}',
      '.dshpm-chip-cancel{display:inline-flex;align-items:center;justify-content:center;width:18px;height:18px;padding:0;border:none;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary,#5f5f66);font-family:inherit;font-size:14px;line-height:1;cursor:pointer}',
      '.dshpm-chip-cancel:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#1b1b20)}',
      '.dshpm-dot{position:absolute;top:2px;right:2px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-focus,#4d6bfe);pointer-events:none}',
      '.dshpm-menu{position:fixed;z-index:2147482000;box-sizing:border-box;min-width:104px;padding:5px;border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));box-shadow:0 14px 36px rgba(0,0,0,.18),0 3px 10px rgba(0,0,0,.08);-webkit-app-region:no-drag;animation:dshpm-pop .12s ease-out}',
      '.dshpm-item{display:flex;align-items:center;gap:10px;width:100%;height:44px;padding:0 10px;border:none;border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#1b1b20);font-family:inherit;font-size:15px;line-height:1;text-align:left;cursor:pointer;outline:none}',
      '.dshpm-item:hover,.dshpm-item:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.dshpm-item:active{background:var(--dsw-alias-interactive-bg-active,rgba(0,0,0,.1))}',
      '.dshpm-icon{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;flex:none;color:var(--dsw-alias-label-secondary,#5f5f66)}',
      '.dshpm-item:hover .dshpm-icon,.dshpm-item:focus-visible .dshpm-icon{color:var(--dsw-alias-label-primary,#1b1b20)}',
      '.dshpm-label{flex:1;white-space:nowrap}',
      '.dshpm-overlay{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:rgba(10,10,14,.22);backdrop-filter:blur(1.5px);-webkit-backdrop-filter:blur(1.5px);animation:dshpm-fade .16s ease-out}',
      '.dshpm-toast{display:flex;align-items:center;gap:12px;padding:16px 22px;border-radius:13px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#1b1b20);font-size:14px;box-shadow:0 16px 44px rgba(0,0,0,.24)}',
      '.dshpm-spinner{width:16px;height:16px;flex:none;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:dshpm-spin .8s linear infinite}',
      '.dshpm-error{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483001;max-width:min(520px,calc(100vw - 32px));box-sizing:border-box;padding:10px 14px;border-radius:10px;background:var(--dsw-alias-state-error-primary,#c62828);color:#fff;font-size:13px;line-height:1.45;box-shadow:0 10px 28px rgba(0,0,0,.24)}',
      '.dshpm-notice{position:fixed;top:14px;left:50%;transform:translateX(-50%);z-index:2147483001;max-width:min(520px,calc(100vw - 32px));box-sizing:border-box;padding:10px 14px;border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));color:var(--dsw-alias-label-primary,#1b1b20);font-size:13px;line-height:1.45;box-shadow:0 10px 28px rgba(0,0,0,.18)}',
      '.dshpm-field{display:flex;align-items:center;gap:8px;padding:0 0 4px}',
      '.dshpm-input{width:76px;height:30px;box-sizing:border-box;padding:0 6px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary,#1b1b20);font-family:inherit;font-size:14px;text-align:center;outline:none}',
      '.dshpm-input:focus-visible{border-color:var(--dsw-alias-state-focus,#4d6bfe)}',
      '.dshpm-field-label{font-size:13px;color:var(--dsw-alias-label-secondary,#5f5f66)}',
      '.dshpm-hint{padding:0 0 10px;font-size:12px;line-height:1.4;color:var(--dsw-alias-label-secondary,#5f5f66)}',
      '.dshpm-cfg{display:flex;flex-direction:column;gap:16px;max-width:520px}',
      '.dshpm-cfg-field{display:flex;flex-direction:column;gap:6px}',
      '.dshpm-cfg-label{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary,#1b1b20)}',
      '.dshpm-cfg-hint{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary,#5f5f66)}',
      '.dshpm-cfg-input{width:96px;height:32px;box-sizing:border-box;padding:0 8px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary,#1b1b20);font-family:inherit;font-size:14px;text-align:center;outline:none}',
      '.dshpm-cfg-input:focus-visible{border-color:var(--dsw-alias-state-focus,#4d6bfe)}',
      '.dshpm-cfg-textarea{width:100%;min-height:96px;box-sizing:border-box;padding:8px 10px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:7px;background:transparent;color:var(--dsw-alias-label-primary,#1b1b20);font-family:inherit;font-size:13px;line-height:1.5;resize:vertical;outline:none}',
      '.dshpm-cfg-textarea:focus-visible{border-color:var(--dsw-alias-state-focus,#4d6bfe)}',
      '.dshpm-cfg-textarea:disabled{opacity:.55}',
      '.dshpm-cfg-check{display:flex;align-items:center;gap:8px;font-size:14px;color:var(--dsw-alias-label-primary,#1b1b20);cursor:pointer}',
      '.dshpm-cfg-actions{display:flex;align-items:center;gap:12px}',
      '.dshpm-cfg-button{height:32px;padding:0 16px;border:none;border-radius:7px;background:var(--dsw-alias-state-focus,#4d6bfe);color:#fff;font-family:inherit;font-size:14px;cursor:pointer}',
      '.dshpm-cfg-button:disabled{opacity:.5;cursor:default}',
      '.dshpm-cfg-status{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary,#5f5f66)}',
      '.dshpm-backdrop{position:fixed;inset:0;z-index:2147482500;display:flex;align-items:center;justify-content:center;padding:16px;background:rgba(10,10,14,.28);backdrop-filter:blur(1.5px);-webkit-backdrop-filter:blur(1.5px);animation:dshpm-fade .16s ease-out}',
      '.dshpm-dialog{width:min(360px,100%);box-sizing:border-box;padding:16px;border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.08));box-shadow:0 18px 48px rgba(0,0,0,.24);animation:dshpm-pop .14s ease-out}',
      '.dshpm-dialog-title{margin:0 0 10px;font-size:15px;font-weight:500;color:var(--dsw-alias-label-primary,#1b1b20)}',
      '.dshpm-dialog-action{display:flex;align-items:center;gap:12px;width:100%;height:44px;padding:0 12px;border:none;border-radius:9px;background:transparent;color:var(--dsw-alias-label-primary,#1b1b20);font-family:inherit;font-size:14px;text-align:left;cursor:pointer}',
      '.dshpm-dialog-action:hover,.dshpm-dialog-action:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}',
      '.dshpm-dialog-footer{display:flex;justify-content:flex-end;margin-top:10px}',
      '.dshpm-dialog-text{margin:0 0 10px;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary,#5f5f66)}',
      '.dshpm-dialog-list{margin:0 0 4px;padding-left:18px;font-size:13px;line-height:1.7;color:var(--dsw-alias-label-primary,#1b1b20);word-break:break-all}',
      '.dshpm-dialog-cancel{height:32px;padding:0 14px;border:1px solid var(--dsw-alias-border-l1,rgba(0,0,0,.12));border-radius:8px;background:transparent;color:var(--dsw-alias-label-primary,#1b1b20);font-family:inherit;font-size:14px;cursor:pointer}',
      '@keyframes dshpm-pop{from{opacity:0;transform:translateY(-4px) scale(.985)}to{opacity:1;transform:none}}',
      '@keyframes dshpm-fade{from{opacity:0}to{opacity:1}}',
      '@keyframes dshpm-spin{to{transform:rotate(360deg)}}',
    ].join('')

    let cssTag = null
    function ensureCss() {
      if (typeof document === 'undefined') return
      if (cssTag !== null && cssTag.isConnected && cssTag.textContent === CSS) return
      let tag = document.querySelector(`style[data-plugin-css="${CSS_ID}"]`)
      if (tag === null) {
        tag = document.createElement('style')
        tag.dataset.pluginCss = CSS_ID
        document.head.append(tag)
      }
      if (tag.textContent !== CSS) tag.textContent = CSS
      cssTag = tag
    }

    function Icon({ size = 20, children }) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, children)
    }

    const PowerIcon = ({ size = 20 }) => h(Icon, { size },
      h('path', { d: 'M12 3.2v8.4' }),
      h('path', { d: 'M6.15 6.55a8 8 0 1 0 11.7 0' }))

    const RestartIcon = ({ size = 20 }) => h(Icon, { size },
      h('path', { d: 'M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }),
      h('path', { d: 'M3 3v5h5' }))

    const RefreshIcon = ({ size = 20 }) => h(Icon, { size },
      h('path', { d: 'M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8' }),
      h('path', { d: 'M21 3v5h-5' }),
      h('path', { d: 'M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16' }),
      h('path', { d: 'M3 21v-5h5' }))

    const ClockIcon = ({ size = 20 }) => h(Icon, { size },
      h('circle', { cx: 12, cy: 12, r: 8.6 }),
      h('path', { d: 'M12 7.2V12l3.3 2' }))

    const CancelIcon = ({ size = 20 }) => h(Icon, { size },
      h('path', { d: 'M7 7l10 10' }),
      h('path', { d: 'M17 7L7 17' }))

    function MenuItem({ icon, label, onSelect, itemRef, ...rest }) {
      return h('button', {
        ...rest,
        type: 'button',
        role: 'menuitem',
        tabIndex: -1,
        ref: itemRef,
        className: 'dshpm-item',
        onClick: onSelect,
      },
      h('span', { className: 'dshpm-icon' }, icon),
      h('span', { className: 'dshpm-label' }, label))
    }

    function DialogAction({ icon, label, action, onSelect }) {
      return h('button', {
        type: 'button',
        className: 'dshpm-dialog-action',
        'data-dsh-power-action': action,
        onClick: onSelect,
      },
      h('span', { className: 'dshpm-icon' }, icon),
      h('span', { className: 'dshpm-label' }, label))
    }

    function Modal({ label, dataAttr, onClose, children }) {
      return h('div', {
        className: 'dshpm-backdrop',
        [dataAttr]: '',
        onMouseDown: (event) => {
          if (event.target === event.currentTarget) onClose()
        },
      },
      h('div', {
        className: 'dshpm-dialog',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': label,
      }, children,
      h('div', { className: 'dshpm-dialog-footer' },
        h('button', {
          type: 'button',
          className: 'dshpm-dialog-cancel',
          onClick: onClose,
        }, '取消'))))
    }

    function isValidMinutes(value) {
      return Number.isInteger(value) && value >= 1 && value <= MAX_MINUTES
    }

    function clockOf(timestamp) {
      const date = new Date(timestamp)
      return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
    }

    function actionText(action) {
      if (action === 'shutdown' || action === 'wait-shutdown') return '关闭'
      if (action === 'restart' || action === 'wait-restart') return '重启'
      return '先关后启'
    }

    function formatRemaining(ms) {
      if (ms === null) return ''
      const total = Math.ceil(ms / 1000)
      const mins = Math.floor(total / 60)
      const secs = total % 60
      return mins > 0 ? `${String(mins)}:${String(secs).padStart(2, '0')}` : `${String(secs)} 秒`
    }

    async function fetchJson(path, options) {
      const response = await fetch(`${API_BASE}${path}`, {
        credentials: 'same-origin',
        cache: 'no-store',
        ...options,
      })
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      return { ok: response.ok, status: response.status, payload }
    }

    async function readHealth(timeoutMs = HEALTH_TIMEOUT_MS) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null
      const timer = controller === null ? null : window.setTimeout(() => controller.abort(), timeoutMs)
      try {
        const result = await fetchJson('/health', {
          signal: controller === null ? undefined : controller.signal,
        })
        if (!result.ok || result.payload === null || typeof result.payload !== 'object') {
          return { kind: 'http', status: result.status }
        }
        return { kind: 'ok', payload: result.payload }
      } catch (error) {
        const aborted = error !== null && typeof error === 'object' && error.name === 'AbortError'
        return { kind: aborted ? 'timeout' : 'gone' }
      } finally {
        if (timer !== null) window.clearTimeout(timer)
      }
    }

    /**
     * Compare live plugin client bundle revisions against the mount snapshot.
     * Returns null when unable to judge (unsupported host or failed fetch) so
     * the reload guard fails open rather than blocking legitimate reloads.
     */
    async function fetchChangedBundles(bootBundles) {
      if (bootBundles === null) return null
      try {
        const { ok, payload } = await fetchJson('/bundles')
        if (!ok || payload === null || payload.ok !== true || payload.supported !== true || !Array.isArray(payload.bundles)) {
          return null
        }
        const changed = []
        for (const item of payload.bundles) {
          if (item !== null && typeof item === 'object' && typeof item.name === 'string') {
            if (bootBundles[item.name] !== String(item.rev)) changed.push(item.name)
          }
        }
        return changed
      } catch {
        return null
      }
    }

    function useTimedState() {
      const [value, setValue] = react.useState(null)
      const timerRef = react.useRef(null)
      const clear = react.useCallback(() => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
          timerRef.current = null
        }
        setValue(null)
      }, [])
      const show = react.useCallback((message, durationMs) => {
        if (timerRef.current !== null) {
          window.clearTimeout(timerRef.current)
          timerRef.current = null
        }
        setValue(message)
        if (durationMs > 0) {
          timerRef.current = window.setTimeout(() => {
            timerRef.current = null
            setValue(null)
          }, durationMs)
        }
      }, [])
      react.useEffect(() => () => {
        if (timerRef.current !== null) window.clearTimeout(timerRef.current)
      }, [])
      return [value, show, clear]
    }

    function PowerMenuButton({ placement = 'floating' } = {}) {
      const [open, setOpen] = react.useState(false)
      const [anchor, setAnchor] = react.useState(null)
      const [phase, setPhase] = react.useState(null)
      const [error, showError, clearError] = useTimedState()
      const [notice, showNotice] = useTimedState()
      const [dialog, setDialog] = react.useState(false)
      const [bootBundles, setBootBundles] = react.useState(null)
      const [refreshWarn, setRefreshWarn] = react.useState(null)
      const [drift, setDrift] = react.useState(null)
      const [minutesText, setMinutesText] = react.useState('10')
      const [scheduled, setScheduled] = react.useState(null)
      const [remainingMs, setRemainingMs] = react.useState(null)
      const [runningAgents, setRunningAgents] = react.useState(null)
      const [chipAnchor, setChipAnchor] = react.useState(null)

      const triggerRef = react.useRef(null)
      const menuRef = react.useRef(null)
      const hoverCloseRef = react.useRef(null)
      const itemRefs = react.useRef([])
      const phaseRef = react.useRef(null)
      const watchRef = react.useRef(null)
      const minutesRef = react.useRef(null)
      const configLoadedRef = react.useRef(false)

      const cancelHoverClose = () => {
        if (hoverCloseRef.current !== null) {
          window.clearTimeout(hoverCloseRef.current)
          hoverCloseRef.current = null
        }
      }
      const scheduleHoverClose = () => {
        cancelHoverClose()
        hoverCloseRef.current = window.setTimeout(() => {
          hoverCloseRef.current = null
          setOpen(false)
        }, 220)
      }
      const openOnHover = () => {
        if (dialog || refreshWarn !== null || phaseRef.current !== null) return
        cancelHoverClose()
        clearError()
        setOpen(true)
      }
      react.useEffect(() => () => cancelHoverClose(), [])

      const place = react.useCallback(() => {
        const el = triggerRef.current
        if (el === null) return
        const rect = el.getBoundingClientRect()
        const menuHeight = 190
        const menuWidth = 130
        const openUp = window.innerHeight - rect.bottom < menuHeight + 16
        const openLeft = window.innerWidth - rect.right < menuWidth + 16
        setAnchor({
          ...(openUp
            ? { bottom: Math.max(8, Math.round(window.innerHeight - rect.top + 8)) }
            : { top: Math.round(rect.bottom + 8) }),
          ...(openLeft
            ? { right: Math.max(8, Math.round(window.innerWidth - rect.right)) }
            : { left: Math.round(rect.right + 8) }),
        })
      }, [])

      react.useEffect(() => {
        if (!open) return undefined
        place()
        window.addEventListener('resize', place)
        window.addEventListener('scroll', place, true)
        return () => {
          window.removeEventListener('resize', place)
          window.removeEventListener('scroll', place, true)
        }
      }, [open, place])

      const placeChip = react.useCallback(() => {
        const el = triggerRef.current
        if (el === null) return
        const rect = el.getBoundingClientRect()
        setChipAnchor({
          top: Math.round(rect.bottom + 6),
          right: Math.max(8, Math.round(window.innerWidth - rect.right)),
        })
      }, [])

      react.useEffect(() => {
        if (scheduled === null) {
          setChipAnchor(null)
          return undefined
        }
        placeChip()
        window.addEventListener('resize', placeChip)
        window.addEventListener('scroll', placeChip, true)
        return () => {
          window.removeEventListener('resize', placeChip)
          window.removeEventListener('scroll', placeChip, true)
        }
      }, [scheduled, placeChip])

      react.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (event) => {
          if (menuRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) return
          setOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault()
            setOpen(false)
            triggerRef.current?.focus()
          }
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])

      // Load config once at mount (to restore any active schedule chip) and whenever the menu opens.
      react.useEffect(() => {
        if (!open && configLoadedRef.current) return undefined
        configLoadedRef.current = true
        let alive = true
        fetchJson('/config')
          .then(({ ok, payload }) => {
            if (!alive || !ok || payload === null || payload.ok !== true) return
            const mins = Number(payload.delayedRestartMinutes)
            if (isValidMinutes(mins)) setMinutesText(String(mins))
            setScheduled(payload.scheduled ?? null)
          })
          .catch(() => {})
        return () => { alive = false }
      }, [open])

      // Take initial snapshot of plugin client bundle revisions once at mount.
      react.useEffect(() => {
        let alive = true
        fetchJson('/bundles')
          .then(({ ok, payload }) => {
            if (!alive || !ok || payload === null || payload.ok !== true) return
            if (payload.supported !== true || !Array.isArray(payload.bundles)) return
            const map = {}
            for (const item of payload.bundles) {
              if (item !== null && typeof item === 'object' && typeof item.name === 'string') {
                map[item.name] = String(item.rev)
              }
            }
            setBootBundles(map)
          })
          .catch(() => {})
        return () => { alive = false }
      }, [])

      react.useEffect(() => {
        if (!dialog) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setDialog(false)
        }
        document.addEventListener('keydown', onKeyDown, true)
        const frame = window.requestAnimationFrame(() => {
          const el = minutesRef.current
          if (el) {
            el.focus()
            el.select()
          }
        })
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          window.cancelAnimationFrame(frame)
        }
      }, [dialog])

      react.useEffect(() => {
        if (refreshWarn === null) return undefined
        const onKeyDown = (event) => {
          if (event.key !== 'Escape') return
          event.preventDefault()
          setRefreshWarn(null)
        }
        document.addEventListener('keydown', onKeyDown, true)
        return () => document.removeEventListener('keydown', onKeyDown, true)
      }, [refreshWarn])

      react.useEffect(() => {
        if (scheduled === null || typeof scheduled.at !== 'number') {
          setRemainingMs(null)
          return undefined
        }
        const update = () => setRemainingMs(Math.max(0, scheduled.at - Date.now()))
        update()
        const id = window.setInterval(update, 1000)
        return () => window.clearInterval(id)
      }, [scheduled])

      react.useEffect(() => {
        if (scheduled === null || scheduled.waitForIdle !== true) {
          setRunningAgents(null)
          return undefined
        }
        let alive = true
        const check = async () => {
          const health = await readHealth()
          if (alive && health.kind === 'ok' && Number.isInteger(health.payload.runningAgents)) {
            setRunningAgents(health.payload.runningAgents)
          }
        }
        void check()
        const id = window.setInterval(check, 2000)
        return () => {
          alive = false
          window.clearInterval(id)
        }
      }, [scheduled])

      // Poll for bundle drift every 30s and when the window regains focus/visibility.
      // Intentionally skips an immediate check right after mount because `bootBundles` was just fetched.
      react.useEffect(() => {
        if (bootBundles === null) return undefined
        let alive = true
        const check = async () => {
          if (document.hidden) return
          const changed = await fetchChangedBundles(bootBundles)
          if (!alive || changed === null) return
          setDrift(changed.length === 0 ? null : changed)
        }
        const timer = window.setInterval(() => { void check() }, DRIFT_POLL_MS)
        const onWake = () => { void check() }
        window.addEventListener('focus', onWake)
        document.addEventListener('visibilitychange', onWake)
        return () => {
          alive = false
          window.clearInterval(timer)
          window.removeEventListener('focus', onWake)
          document.removeEventListener('visibilitychange', onWake)
        }
      }, [bootBundles])

      // Intercept Cmd/Ctrl+R and F5 in capture phase and check bundle revisions live.
      react.useEffect(() => {
        const onKeyDown = (event) => {
          const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
          if (key !== 'f5' && !(key === 'r' && (event.metaKey || event.ctrlKey))) return
          event.preventDefault()
          event.stopPropagation()
          void (async () => {
            const changed = await fetchChangedBundles(bootBundles)
            if (changed !== null && changed.length > 0) setRefreshWarn(changed)
            else window.location.reload()
          })()
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [bootBundles])

      // Fallback guard for menu-bar / context-menu reloads when drift was already detected.
      react.useEffect(() => {
        if (drift === null) return undefined
        const onBeforeUnload = (event) => {
          event.preventDefault()
          event.returnValue = ''
        }
        window.addEventListener('beforeunload', onBeforeUnload)
        return () => window.removeEventListener('beforeunload', onBeforeUnload)
      }, [drift])

      const onMenuKeyDown = (event) => {
        const items = itemRefs.current.filter(Boolean)
        if (items.length === 0) return
        const index = items.indexOf(document.activeElement)
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          items[(index + 1 + items.length) % items.length].focus()
        } else if (event.key === 'ArrowUp') {
          event.preventDefault()
          items[(index - 1 + items.length) % items.length].focus()
        } else if (event.key === 'Home') {
          event.preventDefault()
          items[0].focus()
        } else if (event.key === 'End') {
          event.preventDefault()
          items[items.length - 1].focus()
        } else if (event.key === 'Tab') {
          setOpen(false)
        }
      }

      const stopTransitionWatch = () => {
        if (watchRef.current === null) return
        window.clearInterval(watchRef.current)
        watchRef.current = null
      }

      const watchTransition = (endpoint) => {
        stopTransitionWatch()
        const startedAt = Date.now()
        const label = endpoint === 'shutdown' ? '关闭' : '重启'
        let stuck = 0
        watchRef.current = window.setInterval(async () => {
          if (phaseRef.current !== endpoint) {
            stopTransitionWatch()
            return
          }
          if (Date.now() - startedAt > 5 * 60 * 1000) {
            stopTransitionWatch()
            phaseRef.current = null
            setPhase(null)
            showError(`${label}在 5 分钟内没有完成，后台可能仍在进行；如果窗口没有关闭，可以再试一次。`, 8000)
            return
          }
          const health = await readHealth()
          if (phaseRef.current !== endpoint) {
            stopTransitionWatch()
            return
          }
          if (health.kind === 'gone') return
          if (health.kind === 'timeout') {
            stuck += 1
            if (stuck >= HEALTH_STUCK_POLLS) {
              stopTransitionWatch()
              phaseRef.current = null
              setPhase(null)
              showError(`${label}没有完成：宿主进程还在，但一直没有应答。请退出 DSH 后重新打开。`, 15000)
            }
            return
          }
          stuck = 0
          if (health.kind !== 'ok') return
          const payload = health.payload
          if (payload.lastResult !== null && typeof payload.lastResult === 'object' && payload.lastResult.ok === true) {
            stopTransitionWatch()
            phaseRef.current = null
            setPhase(null)
            return
          }
          if (payload.pending === null) {
            stopTransitionWatch()
            phaseRef.current = null
            setPhase(null)
            const reason = payload.lastResult !== null && typeof payload.lastResult === 'object'
              && typeof payload.lastResult.error === 'string' && payload.lastResult.error !== ''
              ? payload.lastResult.error
              : '后台已经退出'
            showError(`${label}没有执行：${reason}。可以再试一次。`, 8000)
          }
        }, 2000)
      }

      react.useEffect(() => () => stopTransitionWatch(), [])

      const run = async (endpoint, body, options = {}) => {
        if (phaseRef.current !== null) return
        const blocking = options.blocking !== false
        setOpen(false)
        clearError()
        if (blocking) {
          phaseRef.current = endpoint
          setPhase(endpoint)
        }
        try {
          const { ok, status, payload } = await fetchJson(`/${endpoint}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body ?? {}),
          })
          if (!ok || payload === null || payload.ok === false) {
            throw new Error((payload && payload.error) || `HTTP ${status}`)
          }
          if (payload.scheduled !== undefined) setScheduled(payload.scheduled ?? null)
          if (!blocking) showNotice(options.notice ?? '已设定', 6000)
          else watchTransition(endpoint)
        } catch (err) {
          stopTransitionWatch()
          phaseRef.current = null
          setPhase(null)
          showError(`操作未执行：${err instanceof Error ? err.message : String(err)}`, 7000)
        }
      }

      const refresh = async () => {
        setOpen(false)
        clearError()
        const changed = await fetchChangedBundles(bootBundles)
        if (changed === null || changed.length === 0) window.location.reload()
        else setRefreshWarn(changed)
      }

      const minutes = Number.parseInt(minutesText, 10)
      const minutesValid = isValidMinutes(minutes)
      const remainingLabel = formatRemaining(remainingMs)
      const waitingText = runningAgents === null
        ? '等待 AI 空闲'
        : runningAgents === 0 ? '即将执行' : `等待 ${runningAgents} 个 AI 空闲`
      const countdownText = scheduled === null
        ? ''
        : remainingMs === 0
          ? (scheduled.waitForIdle === true ? waitingText : '即将执行')
          : `${remainingLabel} 后${actionText(scheduled.action)}`
      const scheduleLabel = scheduled === null
        ? '定时'
        : scheduled.waitForIdle === true && scheduled.minutes === 0
          ? countdownText
          : `定时（${countdownText}）`
      const minutesLabel = minutesValid ? String(minutes) : 'N'

      const openDialog = () => {
        setOpen(false)
        clearError()
        setDialog(true)
      }

      const scheduleAction = (action, message, waitForIdle = false) => {
        const waitOnly = action === 'wait-shutdown' || action === 'wait-restart'
        if (!waitOnly && !minutesValid) return
        setDialog(false)
        run('schedule', waitOnly ? { action } : { action, minutes, waitForIdle }, {
          blocking: action === 'restart-delayed',
          notice: message,
        })
      }

      const menu = open && h('div', {
        ref: menuRef,
        className: 'dshpm-menu',
        role: 'menu',
        'data-dshpm-menu': '',
        'aria-label': '电源菜单',
        style: anchor === null ? { top: 60, right: 16 } : anchor,
        onMouseEnter: cancelHoverClose,
        onMouseLeave: scheduleHoverClose,
        onKeyDown: onMenuKeyDown,
      }, [
        h(MenuItem, {
          key: 'refresh',
          icon: h(RefreshIcon, { size: 21 }),
          label: '刷新',
          'data-dsh-power-action': 'refresh',
          itemRef: (el) => { itemRefs.current[0] = el },
          onSelect: refresh,
        }),
        h(MenuItem, {
          key: 'restart',
          icon: h(RestartIcon, { size: 21 }),
          label: '重启',
          'data-dsh-power-action': 'restart',
          itemRef: (el) => { itemRefs.current[1] = el },
          onSelect: () => run('restart'),
        }),
        h(MenuItem, {
          key: 'schedule',
          icon: h(ClockIcon, { size: 21 }),
          label: scheduleLabel,
          'data-dsh-power-action': 'schedule',
          itemRef: (el) => { itemRefs.current[2] = el },
          onSelect: openDialog,
        }),
        h(MenuItem, {
          key: 'shutdown',
          icon: h(PowerIcon, { size: 21 }),
          label: '关闭',
          'data-dsh-power-action': 'shutdown',
          itemRef: (el) => { itemRefs.current[3] = el },
          onSelect: () => run('shutdown'),
        }),
      ])

      const chip = scheduled !== null && chipAnchor !== null && !open && !dialog && h('div', {
        className: 'dshpm-chip',
        style: chipAnchor,
        'data-dshpm-chip': '',
      },
      h('span', null, countdownText),
      h('button', {
        type: 'button',
        className: 'dshpm-chip-cancel',
        title: '取消定时',
        'aria-label': '取消定时',
        onClick: () => run('cancel', {}, { blocking: false, notice: '已取消定时' }),
      }, '×'))

      const dialogLayer = dialog && h(Modal, {
        label: '定时',
        dataAttr: 'data-dshpm-backdrop',
        onClose: () => setDialog(false),
      },
      h('h2', { className: 'dshpm-dialog-title' }, '定时'),
      h('div', { className: 'dshpm-field' },
        h('input', {
          ref: minutesRef,
          className: 'dshpm-input',
          type: 'number',
          min: 1,
          max: MAX_MINUTES,
          step: 1,
          value: minutesText,
          'aria-label': '分钟数',
          'data-dshpm-minutes': '',
          onChange: (event) => setMinutesText(event.target.value),
        }),
        h('span', { className: 'dshpm-field-label' }, '分钟后')),
      h('p', { className: 'dshpm-hint' },
        minutesValid ? `将在 ${clockOf(Date.now() + minutes * 60000)} 执行` : `请输入 1–${MAX_MINUTES} 的整数`),
      h(DialogAction, {
        icon: h(ClockIcon, { size: 21 }),
        label: `${minutesLabel} 分钟后关闭`,
        action: 'schedule-shutdown',
        onSelect: () => scheduleAction('shutdown', `已设定：${minutesLabel} 分钟后关闭`),
      }),
      h(DialogAction, {
        icon: h(RestartIcon, { size: 21 }),
        label: `${minutesLabel} 分钟后重启`,
        action: 'schedule-restart',
        onSelect: () => scheduleAction('restart', `已设定：${minutesLabel} 分钟后重启`),
      }),
      h(DialogAction, {
        icon: h(PowerIcon, { size: 21 }),
        label: `现在关闭，${minutesLabel} 分钟后启动`,
        action: 'schedule-restart-delayed',
        onSelect: () => scheduleAction('restart-delayed', ''),
      }),
      h(DialogAction, {
        icon: h(ClockIcon, { size: 21 }),
        label: '等 AI 空闲后关闭',
        action: 'wait-shutdown',
        onSelect: () => scheduleAction('wait-shutdown', '已设定：等 AI 空闲后关闭'),
      }),
      h(DialogAction, {
        icon: h(RestartIcon, { size: 21 }),
        label: '等 AI 空闲后重启',
        action: 'wait-restart',
        onSelect: () => scheduleAction('wait-restart', '已设定：等 AI 空闲后重启'),
      }),
      scheduled !== null && h(DialogAction, {
        icon: h(CancelIcon, { size: 21 }),
        label: '取消已设定的定时',
        action: 'cancel-schedule',
        onSelect: () => { setDialog(false); run('cancel', {}, { blocking: false, notice: '已取消定时' }) },
      }))

      const refreshLayer = refreshWarn !== null && h(Modal, {
        label: '插件文件已改动',
        dataAttr: 'data-dshpm-refresh-warn',
        onClose: () => setRefreshWarn(null),
      },
      h('h2', { className: 'dshpm-dialog-title' }, '插件文件已改动'),
      h('p', { className: 'dshpm-dialog-text' },
        '这些插件的代码在你打开页面之后被改过，刷新会让它们加载失败——DSH 的 bundle 按版本发布，旧版本会被直接拒绝，页面会变成「请关闭应用并重新安装」。'),
      h('ul', { className: 'dshpm-dialog-list' },
        refreshWarn.slice(0, 6).map((item) => h('li', { key: item }, item)),
        refreshWarn.length > 6 && h('li', { key: 'more' }, `…还有 ${String(refreshWarn.length - 6)} 个`)),
      h('p', { className: 'dshpm-dialog-text' }, '重启才会重新扫描磁盘，拿到新的版本号。'),
      h(DialogAction, {
        icon: h(RestartIcon, { size: 21 }),
        label: '重启DSH（推荐）',
        action: 'refresh-warn-restart',
        onSelect: () => { setRefreshWarn(null); run('restart') },
      }),
      h(DialogAction, {
        icon: h(RefreshIcon, { size: 21 }),
        label: '仍然刷新（这些插件会挂）',
        action: 'refresh-warn-force',
        onSelect: () => { setRefreshWarn(null); window.location.reload() },
      }))

      const overlay = phase !== null && h('div', { className: 'dshpm-overlay' },
        h('div', { className: 'dshpm-toast', role: 'status', 'aria-live': 'assertive' },
          h('span', { className: 'dshpm-spinner' }),
          h('span', null, phase === 'shutdown'
            ? '正在关闭DSH…'
            : phase === 'restart-delayed' ? '正在关闭，稍后自动重启…' : '正在重启DSH…')))

      const errorToast = error !== null && h('div', { className: 'dshpm-error', role: 'alert' }, error)
      const noticeToast = notice !== null && h('div', { className: 'dshpm-notice', role: 'status' }, notice)

      const trigger = h('div', {
        className: placement === 'floating' ? 'dshpm-root dshpm-root-floating' : 'dshpm-root',
      },
      h('button', {
        ref: triggerRef,
        type: 'button',
        className: 'dshpm-trigger',
        title: '电源',
        'aria-label': '电源菜单',
        'aria-haspopup': 'menu',
        'aria-expanded': open ? 'true' : 'false',
        'data-dshpm-slot': placement,
        onKeyDown: open ? onMenuKeyDown : undefined,
        onMouseEnter: openOnHover,
        onMouseLeave: scheduleHoverClose,
        onClick: () => {
          cancelHoverClose()
          clearError()
          setOpen(true)
          triggerRef.current?.focus()
        },
      }, h(PowerIcon, { size: 16 }), scheduled !== null && h('span', { className: 'dshpm-dot' })))

      const layers = h(react.Fragment, null, chip, menu, dialogLayer, refreshLayer, overlay, noticeToast, errorToast)
      const canPortal = createPortal !== null && typeof document !== 'undefined'
      return h(react.Fragment, null, trigger, canPortal ? createPortal(layers, document.body) : layers)
    }

    /** Always render as a fixed top-right portal; avoids header MutationObserver overhead. */
    function PowerMenuSlot() {
      const button = h(PowerMenuButton, { placement: 'floating' })
      return createPortal !== null && typeof document !== 'undefined'
        ? createPortal(button, document.body)
        : button
    }

    function onWindows() {
      try {
        const marked = document.documentElement?.getAttribute?.('data-platform')
        if (typeof marked === 'string' && marked !== '') return marked === 'win32'
        return /Windows NT|Win64|WOW64/u.test(String(navigator.userAgent ?? ''))
      } catch {
        return false
      }
    }

    function PowerMenuConfigPage({ view }) {
      const [minutes, setMinutes] = react.useState('10')
      const [guidance, setGuidance] = react.useState(true)
      const [text, setText] = react.useState('')
      const [defaultText, setDefaultText] = react.useState('')
      const [ready, setReady] = react.useState(false)
      const [busy, setBusy] = react.useState(false)
      const [status, setStatus] = react.useState(null)

      react.useEffect(() => {
        let alive = true
        fetchJson('/config')
          .then(({ ok, payload }) => {
            if (!alive) return
            if (!ok || payload === null || payload.ok !== true) {
              setStatus('读取配置失败')
              return
            }
            const fallback = typeof payload.defaultGuidanceText === 'string' ? payload.defaultGuidanceText : ''
            const stored = typeof payload.restartGuidanceText === 'string' ? payload.restartGuidanceText : ''
            setDefaultText(fallback)
            setMinutes(String(payload.delayedRestartMinutes))
            setGuidance(payload.restartGuidance !== false)
            setText(stored === '' ? fallback : stored)
            setReady(true)
          })
          .catch(() => { if (alive) setStatus('读取配置失败') })
        return () => { alive = false }
      }, [])

      if (view === 'summary') {
        return `定时默认 ${minutes} 分钟 · 提示词${guidance ? '开' : '关'}`
      }

      const save = async () => {
        const parsed = Number.parseInt(minutes, 10)
        if (!isValidMinutes(parsed)) {
          setStatus(`分钟数需要是 1–${MAX_MINUTES} 的整数`)
          return
        }
        setBusy(true)
        setStatus(null)
        try {
          const { ok, status: code, payload } = await fetchJson('/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              delayedRestartMinutes: parsed,
              restartGuidance: guidance,
              restartGuidanceText: text,
            }),
          })
          if (!ok || payload === null || payload.ok === false) {
            throw new Error((payload && payload.error) || `HTTP ${code}`)
          }
          setStatus('已保存，下一个请求生效')
        } catch (error) {
          setStatus(`保存失败：${error instanceof Error ? error.message : String(error)}`)
        } finally {
          setBusy(false)
        }
      }

      return h('div', { className: 'dshpm-cfg' },
        h('div', { className: 'dshpm-cfg-field' },
          h('label', { className: 'dshpm-cfg-label', htmlFor: 'dshpm-cfg-minutes' }, '定时弹窗的默认分钟数'),
          h('input', {
            id: 'dshpm-cfg-minutes',
            className: 'dshpm-cfg-input',
            type: 'number',
            min: 1,
            max: MAX_MINUTES,
            step: 1,
            value: minutes,
            disabled: !ready,
            onChange: (event) => { setMinutes(event.target.value); setStatus(null) },
          }),
          h('p', { className: 'dshpm-cfg-hint' },
            `1–${MAX_MINUTES}。弹窗里每次都能临时改数字，这里只决定打开弹窗时的默认值。`)),
        h('div', { className: 'dshpm-cfg-field' },
          h('label', { className: 'dshpm-cfg-check' },
            h('input', {
              type: 'checkbox',
              checked: guidance,
              disabled: !ready,
              onChange: (event) => { setGuidance(event.target.checked); setStatus(null) },
            }),
            '注入提示词')),
        h('div', { className: 'dshpm-cfg-field' },
          h('label', { className: 'dshpm-cfg-label', htmlFor: 'dshpm-cfg-text' }, '提示词内容'),
          h('textarea', {
            id: 'dshpm-cfg-text',
            className: 'dshpm-cfg-textarea',
            value: text,
            disabled: !ready || !guidance,
            maxLength: 2000,
            placeholder: defaultText,
            onChange: (event) => { setText(event.target.value); setStatus(null) },
          }),
          h('p', { className: 'dshpm-cfg-hint' }, `${String(text.length)}/2000`)),
        h('div', { className: 'dshpm-cfg-actions' },
          h('button', {
            type: 'button',
            className: 'dshpm-cfg-button',
            disabled: !ready || busy,
            onClick: save,
          }, busy ? '保存中…' : '保存'),
          status !== null && h('p', { className: 'dshpm-cfg-status' }, status)))
    }

    function apply(ctx) {
      if (!onWindows()) return
      ensureCss()
      ctx.slots.inject('shell.overlay', () => ctx.slots.register({
        name: 'shell.overlay',
        id: 'dsh-power-menu',
        order: 100,
        registrant: 'dsh-power-menu',
      }, PowerMenuSlot))

      ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
        name: 'plugins.row.config',
        key: '@dddmuc/dsh-power-menu-win#dsh-power-menu-win',
        registrant: 'dsh-power-menu-win',
      }, PowerMenuConfigPage))
    }

    exports.apply = apply
    exports.inject = inject
    return module.exports
  },
})
