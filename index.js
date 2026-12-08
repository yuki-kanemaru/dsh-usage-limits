/**
 * dsh-usage-limits — Host plugin half.
 *
 * Fetches usage limits for ChatGPT, Claude, Gemini (Antigravity), and Mistral,
 * tracks DSH local fallback usage via `session/event` (`request/context` +
 * `assistant/message` + `assistant/attempt`), manages optional Mistral Admin
 * cookie via DSH credentials store, and serves authenticated same-origin HTTP
 * routes for the left sidebar footer widget and detail panel.
 */
import { statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { computeBackoffMs } from './lib/backoff.js'
import { createConfigStore, PROVIDER_IDS } from './lib/config-store.js'
import { readRequestBody } from './lib/http-body.js'
import { createUsageTracker } from './lib/usage-tracker.js'
import { createPcMonitor } from './lib/pc-monitor.js'
import { inspectAgyHook, installAgyHook, resolveAgySettingsPath, uninstallAgyHook } from './lib/agy-hook-setup.js'
import { fetchChatGptQuota } from './lib/providers/chatgpt.js'
import { fetchClaudeQuota } from './lib/providers/claude.js'
import { fetchGeminiQuota } from './lib/providers/gemini.js'
import { fetchMistralQuota } from './lib/providers/mistral.js'

export const name = 'dsh-usage-limits'
const ROUTE_PREFIX = '/_dsh/dsh-usage-limits'
const LOG_TAG = '[dsh-usage-limits]'
// PCサンプル間隔: 可視クライアントがいる（直近の /status 要求が VISIBLE_WINDOW_MS 以内）ときは短く、いないときは長く。
const PC_INTERVAL_VISIBLE_MS = 15_000
const PC_INTERVAL_IDLE_MS = 60_000
const VISIBLE_WINDOW_MS = 60_000
const AGY_HOOK_CACHE_TTL_MS = 5_000

function respondJson(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(JSON.stringify(payload))
}

function disabledProviderSnapshot(id, nowMs = Date.now()) {
  return {
    id,
    enabled: false,
    status: 'disabled',
    source: 'none',
    plan: null,
    fetchedAt: nowMs,
    stale: false,
    windows: [],
    credits: null,
    spend: null,
    error: null,
  }
}

export function createUsageLimitsService(options = {}) {
  const configStore = createConfigStore({ dataDir: options.dataDir })
  const tracker = createUsageTracker({ dataDir: configStore.dataDir })
  const pcMonitor = createPcMonitor({ dataDir: configStore.dataDir, ...(options.pcMonitorOptions || {}) })
  const getCredentials = typeof options.getCredentials === 'function' ? options.getCredentials : () => undefined
  const getDetectedGeminiPlan = typeof options.getDetectedGeminiPlan === 'function' ? options.getDetectedGeminiPlan : () => null
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch

  const nowFn = typeof options.now === 'function' ? options.now : Date.now
  const chatgptAuthFile = options.chatgptAuthFile || join(homedir(), '.codex', 'auth.json')
  const claudeCredentialsFile = options.claudeCredentialsFile || join(homedir(), '.claude', '.credentials.json')

  const lastSnapshots = new Map()
  const lastGoodSnapshots = new Map()
  // プロバイダー別のバックオフ状態: { failures, nextAllowedAt, authBlocked, authKey }
  const backoffStates = new Map()
  const inFlight = new Map()
  const fetchedWithoutCredentials = new Set()
  let lastAgyCacheMtimeMs = 0
  let pcInFlight = null
  let lastStatusRequestAt = 0
  let agyHookCache = null

  function noteStatusRequest(nowMs = Date.now()) {
    lastStatusRequestAt = nowMs
  }

  function getPcIntervalMs(nowMs = Date.now()) {
    return nowMs - lastStatusRequestAt < VISIBLE_WINDOW_MS ? PC_INTERVAL_VISIBLE_MS : PC_INTERVAL_IDLE_MS
  }

  function invalidateAgyHookCache() {
    agyHookCache = null
  }

  // settings.json の mtime/size をキーに5秒TTLでキャッシュ（getSnapshot が頻繁に呼ばれるため）。
  function inspectAgyHookCached() {
    const nowMs = Date.now()
    const settingsPath = resolveAgySettingsPath()
    let key = 'missing'
    try {
      const st = statSync(settingsPath)
      key = `${st.mtimeMs}:${st.size}`
    } catch {
      // 未作成。
    }
    if (agyHookCache && agyHookCache.key === key && nowMs - agyHookCache.at < AGY_HOOK_CACHE_TTL_MS) {
      return agyHookCache.value
    }
    const value = inspectAgyHook({ dataDir: configStore.dataDir })
    agyHookCache = { key, at: nowMs, value }
    return value
  }

  function readAgyCacheMtimeMs() {
    try {
      const st = statSync(join(configStore.dataDir, 'agy-quota-cache.json'))
      return Number.isFinite(st.mtimeMs) ? st.mtimeMs : 0
    } catch {
      return 0
    }
  }

  function hasNewerAgyCache() {
    const mtime = readAgyCacheMtimeMs()
    return mtime > 0 && mtime !== lastAgyCacheMtimeMs
  }

  // 認証情報ファイルの mtime（認証切れ停止の解除判定用）。ファイル由来でないプロバイダーは ''。
  function readAuthKey(id) {
    const file = id === 'chatgpt' ? chatgptAuthFile : id === 'claude' ? claudeCredentialsFile : null
    if (!file) return ''
    try {
      return String(statSync(file).mtimeMs)
    } catch {
      return 'missing'
    }
  }

  // 自動更新を見送るべきか（バックオフ中、または認証切れで停止中）。
  function shouldSkipRefresh(id, nowMs) {
    const st = backoffStates.get(id)
    if (!st) return false
    if (st.authBlocked) {
      if (readAuthKey(id) !== st.authKey) {
        backoffStates.delete(id)
        return false
      }
      return true
    }
    return st.nextAllowedAt > nowMs
  }

  // 取得結果からバックオフ状態を更新する（429=指数バックオフ / 認証切れ=停止 / それ以外=リセット）。
  function recordOutcome(id, result, nowMs) {
    if (result.status === 'auth_expired') {
      backoffStates.set(id, { failures: 0, nextAllowedAt: 0, authBlocked: true, authKey: readAuthKey(id) })
    } else if (result.status === 'rate_limited' && result.error?.code === 'RATE_LIMITED') {
      const failures = (backoffStates.get(id)?.failures || 0) + 1
      const waitMs = computeBackoffMs(failures, result.retryAfterMs)
      backoffStates.set(id, { failures, nextAllowedAt: nowMs + waitMs, authBlocked: false, authKey: '' })
    } else {
      backoffStates.delete(id)
    }
  }

  function mergeWithStale(id, next) {
    if (next.status === 'ok' && (next.windows.length > 0 || next.credits || next.spend || next.source === 'statusline')) {
      const fresh = { ...next, dataFetchedAt: next.fetchedAt, attemptedAt: next.fetchedAt }
      lastGoodSnapshots.set(id, fresh)
      lastSnapshots.set(id, fresh)
      return fresh
    }
    if ((next.status === 'error' || next.status === 'rate_limited') && next.windows.length === 0) {
      const good = lastGoodSnapshots.get(id)
      if (good && good.windows.length > 0) {
        // fetchedAt は実データ取得時刻のまま据え置く。今回の試行時刻と失敗内容は別フィールドで併記する。
        const merged = {
          ...good,
          fetchedAt: good.fetchedAt,
          dataFetchedAt: good.dataFetchedAt ?? good.fetchedAt,
          attemptedAt: next.fetchedAt,
          stale: true,
          status: next.status === 'rate_limited' ? 'rate_limited' : good.status,
          error: next.error,
          lastError: next.error,
        }
        lastSnapshots.set(id, merged)
        return merged
      }
    }
    const plain = {
      ...next,
      dataFetchedAt: next.status === 'ok' ? next.fetchedAt : null,
      attemptedAt: next.fetchedAt,
      lastError: next.error ?? null,
    }
    lastSnapshots.set(id, plain)
    return plain
  }

  // 手動操作・設定変更・認証情報の更新などで、バックオフ／認証切れ停止を解除する。
  function clearBackoff(id) {
    if (id) backoffStates.delete(id)
    else backoffStates.clear()
  }

  // opts.auto=true は周期更新: バックオフ中・認証切れ停止中は取得を見送り、前回のスナップショットを返す。
  // 既定（手動 refresh など）はバックオフを無視して実行する。
  async function refreshOne(id, opts = {}) {
    const cfg = configStore.get()
    const pCfg = cfg.providers[id]
    if (!pCfg || pCfg.enabled !== true) {
      const snap = disabledProviderSnapshot(id)
      lastSnapshots.set(id, snap)
      return snap
    }

    if (opts.auto === true && lastSnapshots.has(id) && shouldSkipRefresh(id, nowFn())) {
      return lastSnapshots.get(id)
    }

    if (inFlight.has(id)) {
      return inFlight.get(id)
    }

    const run = (async () => {
      try {
        const credentials = getCredentials()
        if ((id === 'mistral' || id === 'claude') && !credentials) {
          fetchedWithoutCredentials.add(id)
        } else {
          fetchedWithoutCredentials.delete(id)
        }
        let result
        if (id === 'chatgpt') {
          result = await fetchChatGptQuota({ fetchImpl, authFile: chatgptAuthFile, now: nowFn() })
        } else if (id === 'claude') {
          result = await fetchClaudeQuota({ fetchImpl, credentials, credentialsFile: claudeCredentialsFile, now: nowFn() })
        } else if (id === 'gemini') {
          const mtimeBefore = readAgyCacheMtimeMs()
          result = await fetchGeminiQuota({
            dataDir: configStore.dataDir,
            providerConfig: pCfg,
            trackerSummary: tracker.summarize('gemini'),
            detectedPlan: getDetectedGeminiPlan(),
          })
          lastAgyCacheMtimeMs = mtimeBefore
        } else if (id === 'mistral') {
          result = await fetchMistralQuota({
            fetchImpl,
            credentials,
            providerConfig: pCfg,
            trackerSummary: tracker.summarize('mistral'),
          })
        } else {
          return disabledProviderSnapshot(id)
        }
        recordOutcome(id, result, nowFn())
        return mergeWithStale(id, result)
      } catch (err) {
        return mergeWithStale(id, {
          id,
          enabled: true,
          status: 'error',
          source: 'none',
          plan: null,
          fetchedAt: Date.now(),
          stale: false,
          windows: [],
          credits: null,
          spend: null,
          error: {
            code: 'INTERNAL_ERROR',
            message: err instanceof Error ? err.message : 'Unexpected provider error.',
          },
        })
      } finally {
        inFlight.delete(id)
      }
    })()

    inFlight.set(id, run)
    return run
  }

  async function refreshPc(force = false) {
    const cfg = configStore.get()
    if (!cfg.pc || cfg.pc.enabled !== true) {
      return { enabled: false, status: 'disabled', fetchedAt: Date.now() }
    }
    const existing = pcMonitor.getLastSnapshot()
    if (!force && existing && typeof existing.fetchedAt === 'number' && Date.now() - existing.fetchedAt < 4000) {
      return existing
    }
    if (pcInFlight) return pcInFlight
    pcInFlight = (async () => {
      try {
        return await pcMonitor.sample(cfg.pc)
      } catch (err) {
        return {
          enabled: true,
          status: 'error',
          fetchedAt: Date.now(),
          error: {
            code: 'PC_TELEMETRY_ERROR',
            message: err instanceof Error ? err.message : 'Could not read PC metrics.',
          },
        }
      } finally {
        pcInFlight = null
      }
    })()
    return pcInFlight
  }

  // opts.auto=true は周期更新（バックオフ・認証切れ停止を尊重）。省略時はユーザー操作として扱い無視する。
  async function refresh(targetProvider, opts = {}) {
    const auto = opts.auto === true
    if (targetProvider === 'pc') {
      await refreshPc(true)
      return getSnapshot()
    }
    if (targetProvider && PROVIDER_IDS.includes(targetProvider)) {
      await refreshOne(targetProvider, { auto })
      return getSnapshot()
    }
    await Promise.allSettled([...PROVIDER_IDS.map((id) => refreshOne(id, { auto })), refreshPc(true)])
    return getSnapshot()
  }

  // 次回の自動再試行時刻（バックオフ中のみ。認証切れ停止中は null）。
  function retryAtFor(id, nowMs) {
    const st = backoffStates.get(id)
    if (!st || st.authBlocked) return null
    return st.nextAllowedAt > nowMs ? st.nextAllowedAt : null
  }

  function getSnapshot() {
    const cfg = configStore.get()
    const nowMs = nowFn()
    const providers = {}
    for (const id of PROVIDER_IDS) {
      const enabled = cfg.providers[id]?.enabled === true
      if (!enabled) {
        providers[id] = disabledProviderSnapshot(id)
      } else if (lastSnapshots.has(id)) {
        const snap = lastSnapshots.get(id)
        const retryAt = retryAtFor(id, nowMs)
        const authPaused = backoffStates.get(id)?.authBlocked === true
        const base = retryAt || authPaused ? { ...snap, retryAt, authPaused } : snap
        if (id === 'gemini' || id === 'mistral') {
          providers[id] = { ...base, tracker: tracker.summarize(id) }
        } else {
          providers[id] = base
        }
      } else {
        providers[id] = {
          id,
          enabled: true,
          status: 'loading',
          source: 'none',
          plan: null,
          fetchedAt: null,
          stale: false,
          windows: [],
          credits: null,
          spend: null,
          error: null,
        }
      }
    }
    const pcEnabled = cfg.pc?.enabled === true
    const pcSnap = !pcEnabled
      ? { enabled: false, status: 'disabled', fetchedAt: Date.now() }
      : pcMonitor.getLastSnapshot() || { enabled: true, status: 'loading', fetchedAt: null }
    return {
      ok: true,
      config: cfg,
      providers,
      pc: pcSnap,
      order: PROVIDER_IDS,
      agyHook: inspectAgyHookCached(),
      serverTime: Date.now(),
    }
  }

  async function updateConfig(patch) {
    const prev = configStore.get()
    const next = configStore.update(patch)
    const newlyEnabled = PROVIDER_IDS.filter(
      (id) => next.providers[id]?.enabled === true && prev.providers[id]?.enabled !== true,
    )
    // 設定変更は即応答する。再取得は待たずにバックグラウンドで行い、結果は次回のスナップショットに反映する。
    const toRefresh = new Set(newlyEnabled)
    for (const id of newlyEnabled) {
      // 無効化時の 'disabled' スナップショットが残らないよう、loading 表示に戻す。
      lastSnapshots.delete(id)
      clearBackoff(id)
    }
    if (
      next.providers.gemini.budget5hTokens !== prev.providers.gemini.budget5hTokens ||
      next.providers.gemini.budgetWeeklyTokens !== prev.providers.gemini.budgetWeeklyTokens
    ) {
      toRefresh.add('gemini')
    }
    if (
      next.providers.mistral.budgetMonthlyTokens !== prev.providers.mistral.budgetMonthlyTokens ||
      next.providers.mistral.adminBaseURL !== prev.providers.mistral.adminBaseURL ||
      next.providers.mistral.apiBaseURL !== prev.providers.mistral.apiBaseURL
    ) {
      toRefresh.add('mistral')
      clearBackoff('mistral')
    }
    for (const id of toRefresh) {
      void refreshOne(id).catch(() => {})
    }
    // pc 設定が patch に含まれるときだけ比較する（無関係な更新での JSON 比較を避ける）。
    if (patch && typeof patch.pc === 'object' && next.pc.enabled && JSON.stringify(next.pc) !== JSON.stringify(prev.pc)) {
      void refreshPc(true).catch(() => {})
    }
    return getSnapshot()
  }

  async function setMistralCookie(cookieValue) {
    const credentials = getCredentials()
    const ref = configStore.get().providers.mistral.adminCookieEnv || 'MISTRAL_ADMIN_COOKIE'
    if (!credentials || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
      return { ok: false, error: 'DSH credentials service is unavailable.' }
    }
    const trimmed = typeof cookieValue === 'string' ? cookieValue.trim() : ''
    if (!trimmed) {
      await credentials.unset(ref)
    } else {
      await credentials.set(ref, trimmed)
    }
    clearBackoff('mistral')
    await refreshOne('mistral')
    return {
      ok: true,
      configured: Boolean(trimmed),
      snapshot: getSnapshot(),
    }
  }

  async function manageAgyHook(action, force = false) {
    let outcome
    invalidateAgyHookCache()
    if (action === 'install') {
      outcome = installAgyHook({ force, dataDir: configStore.dataDir })
    } else if (action === 'uninstall') {
      outcome = uninstallAgyHook({ dataDir: configStore.dataDir })
    } else {
      outcome = { ok: true, ...inspectAgyHook({ dataDir: configStore.dataDir }) }
    }
    invalidateAgyHookCache()
    clearBackoff('gemini')
    await refreshOne('gemini')
    return {
      ...outcome,
      snapshot: getSnapshot(),
    }
  }

  function needsCredentialRetry(id) {
    return fetchedWithoutCredentials.has(id) && Boolean(getCredentials())
  }

  return {
    configStore,
    tracker,
    pcMonitor,
    getSnapshot,
    refresh,
    refreshOne,
    clearBackoff,
    refreshPc,
    hasNewerAgyCache,
    noteStatusRequest,
    getPcIntervalMs,
    needsCredentialRetry,
    updateConfig,
    setMistralCookie,
    manageAgyHook,
  }
}

function resolveRouteFromSession(session, routeCache) {
  const id = session?.id
  if (id && routeCache.has(id)) return routeCache.get(id)
  const events = Array.isArray(session?.events) ? session.events : null
  if (!events) return null
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev && ev.type === 'request/context' && ev.data && typeof ev.data.provider === 'string') {
      const route = { provider: ev.data.provider, model: typeof ev.data.model === 'string' ? ev.data.model : '' }
      if (id) routeCache.set(id, route)
      return route
    }
  }
  return null
}

export function apply(ctx) {
  let injectedCredentials
  const getCredentials = () => {
    if (injectedCredentials) return injectedCredentials
    try {
      return ctx.get('credentials', false)
    } catch {
      return undefined
    }
  }

  const getDetectedGeminiPlan = () => {
    try {
      const llm = ctx.get('llm', false)
      if (!llm || typeof llm.listProviders !== 'function') return null
      const list = llm.listProviders()
      const agy = Array.isArray(list) ? list.find((p) => p && (p.id === 'agy-acp' || String(p.id || '').includes('agy'))) : null
      return agy?.displayName || null
    } catch {
      return null
    }
  }

  const service = createUsageLimitsService({
    getCredentials,
    getDetectedGeminiPlan,
  })

  // Refresh credential-backed providers as soon as DSH's credentials service
  // mounts (avoids a startup race where Mistral caches `unconfigured` until
  // the next polling tick) and whenever a relevant credential ref is updated.
  ctx.inject(['credentials'], (credCtx) => {
    credCtx.effect(() => {
      injectedCredentials = credCtx.credentials
      const refreshWithCredentials = async (id) => {
        if (!service.configStore.get().providers[id]?.enabled) return
        await service.refreshOne(id)
        if (service.needsCredentialRetry(id)) {
          await service.refreshOne(id)
        }
      }
      void refreshWithCredentials('mistral')
      void refreshWithCredentials('claude')

      let disposeRefListener
      try {
        disposeRefListener = credCtx.on('credentials/reference-updated', (ref) => {
          const cur = service.configStore.get()
          const keyRef = cur.providers.mistral?.apiKeyEnv || 'MISTRAL_API_KEY'
          const cookieRef = cur.providers.mistral?.adminCookieEnv || 'MISTRAL_ADMIN_COOKIE'
          if ((ref === keyRef || ref === cookieRef) && cur.providers.mistral?.enabled) {
            service.clearBackoff('mistral')
            void service.refreshOne('mistral')
          }
          if (ref === 'CLAUDE_CODE_OAUTH_TOKEN' && cur.providers.claude?.enabled) {
            service.clearBackoff('claude')
            void service.refreshOne('claude')
          }
        })
      } catch {
        // Optional event subscription.
      }

      return () => {
        if (typeof disposeRefListener === 'function') disposeRefListener()
        if (injectedCredentials === credCtx.credentials) {
          injectedCredentials = undefined
        }
      }
    }, 'dsh-usage-limits: credentials sync')
  })

  // Auto-repair legacy Windows quoted hook commands written by earlier versions.
  try {
    const hookState = inspectAgyHook({ dataDir: service.configStore.dataDir })
    if (hookState.needsRepair) {
      installAgyHook({ dataDir: service.configStore.dataDir })
    }
  } catch {
    // Non-fatal; user can still repair via settings UI.
  }

  // Track DSH session events accurately using the real `(session, event)` signature.
  const sessionRoutes = new Map()
  try {
    ctx.on('session/event', (session, event) => {
      try {
        if (!event || typeof event !== 'object') return
        const type = event.type
        const data = event.data && typeof event.data === 'object' ? event.data : null
        if (!data) return

        if (type === 'request/context' && typeof data.provider === 'string') {
          if (session?.id) {
            sessionRoutes.set(session.id, {
              provider: data.provider,
              model: typeof data.model === 'string' ? data.model : '',
            })
          }
          return
        }

        if (type === 'assistant/message' && data.usage && typeof data.usage === 'object') {
          const route = resolveRouteFromSession(session, sessionRoutes)
          if (!route) return
          const u = data.usage
          const inputTokens = Number(u.inputTokens ?? u.input_tokens ?? u.prompt_tokens ?? 0) || 0
          const outputTokens = Number(u.outputTokens ?? u.output_tokens ?? u.completion_tokens ?? 0) || 0
          const cacheRead = Number(u.cacheReadTokens ?? u.cache_read_input_tokens ?? 0) || 0
          const cacheWrite = Number(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? 0) || 0
          const totalTokens = Number(u.totalTokens ?? u.total_tokens ?? inputTokens + outputTokens + cacheRead + cacheWrite) || 0
          if (totalTokens > 0) {
            service.tracker.recordUsage({
              provider: route.provider,
              model: route.model,
              inputTokens: inputTokens + cacheRead + cacheWrite,
              outputTokens,
              totalTokens,
              at: typeof event.time === 'number' ? event.time : Date.now(),
            })
          }
          return
        }

        if (type === 'assistant/attempt' && Array.isArray(data.stream)) {
          const route = resolveRouteFromSession(session, sessionRoutes)
          if (!route) return
          for (const rec of data.stream) {
            if (!rec || typeof rec !== 'object') continue
            const errObj = rec.error || rec.failure
            const code = String(errObj?.code || rec.code || '')
            if (code.includes('QUOTA') || code.includes('RATE_LIMIT') || code === '429') {
              service.tracker.recordQuotaError({
                provider: route.provider,
                model: route.model,
                code,
                message: String(errObj?.message || rec.message || ''),
                at: typeof event.time === 'number' ? event.time : Date.now(),
              })
              break
            }
          }
        }
      } catch {
        // Never disrupt session event delivery.
      }
    })

    ctx.on('session/disposed', (session) => {
      if (session?.id) sessionRoutes.delete(session.id)
    })
  } catch {
    // Optional listener.
  }

  let lastPollAt = 0
  ctx.effect(() => {
    void service.refresh()
    lastPollAt = Date.now()
    const timer = setInterval(() => {
      const intervalMs = (service.configStore.get().refreshIntervalSec || 180) * 1000
      if (Date.now() - lastPollAt >= intervalMs) {
        lastPollAt = Date.now()
        void service.refresh(undefined, { auto: true })
      } else {
        if (service.hasNewerAgyCache()) {
          void service.refreshOne('gemini')
        }
      }
      // PC計測は別間隔（可視クライアントなし: 60秒 / あり: 15秒）。プロバイダー更新とは独立。
      if (service.configStore.get().pc?.enabled) {
        const last = service.pcMonitor.getLastSnapshot()
        if (!last || typeof last.fetchedAt !== 'number' || Date.now() - last.fetchedAt >= service.getPcIntervalMs()) {
          void service.refreshPc(false)
        }
      }
    }, 15000)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      sessionRoutes.clear()
      service.tracker.flush()
      service.pcMonitor.flush()
    }
  }, 'dsh-usage-limits: background refresh')

  const ROUTES = {
    status: async () => {
      service.noteStatusRequest()
      const snap = service.getSnapshot()
      const anyLoading = PROVIDER_IDS.some((id) => snap.providers[id]?.status === 'loading')
      if (anyLoading) {
        return service.refresh()
      }
      const tasks = []
      for (const id of ['mistral', 'claude']) {
        if (snap.providers[id]?.enabled && service.needsCredentialRetry(id)) {
          tasks.push(service.refreshOne(id, { auto: true }))
        }
      }
      if (service.hasNewerAgyCache()) {
        tasks.push(service.refreshOne('gemini'))
      }
      if (snap.pc?.enabled && (!snap.pc.fetchedAt || Date.now() - snap.pc.fetchedAt >= service.getPcIntervalMs())) {
        tasks.push(service.refreshPc(false))
      }
      if (tasks.length > 0) {
        await Promise.allSettled(tasks)
        return service.getSnapshot()
      }
      return snap
    },
    refresh: async (args) => {
      const provider = args && typeof args.provider === 'string' ? args.provider : undefined
      return service.refresh(provider)
    },
    config: async (args) => {
      if (!args || typeof args !== 'object') {
        const err = new Error('Config patch object is required.')
        err.status = 400
        throw err
      }
      return service.updateConfig(args)
    },
    'mistral-cookie': async (args) => {
      const cookie = args && typeof args.cookie === 'string' ? args.cookie : ''
      return service.setMistralCookie(cookie)
    },
    'agy-hook': async (args) => {
      const action = args && typeof args.action === 'string' ? args.action : 'inspect'
      const force = Boolean(args && args.force === true)
      return service.manageAgyHook(action, force)
    },
  }

  const MUTATING = new Set(['refresh', 'config', 'mistral-cookie', 'agy-hook'])

  ctx.inject(['connection', 'webServer'], (webCtx) => {
    webCtx.effect(() => {
      try {
        const dispose = webCtx.webServer.register({
          kind: 'prefix',
          path: ROUTE_PREFIX,
          handler: async (req, res) => {
            try {
              const hasGuard = typeof webCtx.connection?.requestRejection === 'function'
              const rejection = hasGuard ? webCtx.connection.requestRejection(req) : undefined
              if (rejection !== undefined) {
                respondJson(res, rejection, {
                  ok: false,
                  error: rejection === 401 ? 'authentication required' : 'request rejected',
                })
                return
              }

              // fail-closed: 認可判定が使えないときは、読み取り（GET/HEAD）以外をすべて拒否する。
              if (!hasGuard && req.method !== 'GET' && req.method !== 'HEAD') {
                respondJson(res, 403, { ok: false, error: 'authorization unavailable' })
                return
              }

              const url = new URL(req.url || '/', 'http://127.0.0.1')
              if (!url.pathname.startsWith(ROUTE_PREFIX + '/')) {
                respondJson(res, 404, { ok: false, error: 'not found' })
                return
              }
              const method = decodeURIComponent(url.pathname.slice(ROUTE_PREFIX.length + 1))
              if (!Object.hasOwn(ROUTES, method)) {
                respondJson(res, 404, { ok: false, error: `unknown method: ${method}` })
                return
              }
              if (MUTATING.has(method) && req.method !== 'POST') {
                respondJson(res, 405, { ok: false, error: 'POST required' })
                return
              }

              let args = null
              if (req.method === 'POST') {
                const raw = await readRequestBody(req, 64 * 1024)
                if (raw.length > 0) {
                  try {
                    args = JSON.parse(raw)
                  } catch {
                    respondJson(res, 400, { ok: false, error: 'invalid JSON body' })
                    return
                  }
                }
              }

              const result = await ROUTES[method](args)
              respondJson(res, 200, result)
            } catch (err) {
              const status = err && typeof err.status === 'number' ? err.status : 500
              if (status === 413) {
                try {
                  res.setHeader('connection', 'close')
                } catch {
                  // Ignore header error.
                }
              }
              respondJson(res, status, {
                ok: false,
                error: status === 500 ? 'internal error' : String(err?.message || err),
              })
            }
          },
        })
        return () => dispose()
      } catch (err) {
        console.warn(LOG_TAG, 'webServer route registration failed:', String(err?.message || err))
      }
    }, 'dsh-usage-limits: web routes')
  })
}

export default {
  name,
  apply,
}
