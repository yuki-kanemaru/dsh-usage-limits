import { readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { readRetryAfterMs } from '../backoff.js'

const DEFAULT_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage'
const DEFAULT_TIMEOUT_MS = 8000
// Claude Code 本体と同じ OAuth トークンエンドポイント／クライアント ID。
const DEFAULT_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token'
const CLAUDE_CODE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e'
const DEFAULT_SCOPES = ['user:profile', 'user:inference', 'user:sessions:claude_code', 'user:mcp_servers', 'user:file_upload']
// 期限切れ直前のトークンは使わずに先に更新する余裕。
const REFRESH_SKEW_MS = 5 * 60 * 1000

// 同時に複数の更新が走ってリフレッシュトークンを二重消費しないよう、ファイル単位で 1 本に束ねる。
const inflightRefresh = new Map()

function clampPct(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  // Anthropic oauth/usage returns utilization in 0..100 (or occasionally 0..1).
  const normalized = value > 0 && value <= 1 ? value * 100 : value
  return Math.max(0, Math.min(100, Math.round(normalized * 10) / 10))
}

export async function readClaudeOAuthToken(options = {}) {
  const env = options.env || process.env
  const envToken = typeof env.CLAUDE_CODE_OAUTH_TOKEN === 'string' ? env.CLAUDE_CODE_OAUTH_TOKEN.trim() : ''
  if (envToken) {
    return { ok: true, accessToken: envToken, source: 'env', subscriptionType: null }
  }

  const credentials = options.credentials
  if (credentials && typeof credentials.resolve === 'function') {
    try {
      const hit = await credentials.resolve('CLAUDE_CODE_OAUTH_TOKEN')
      if (hit && typeof hit.value === 'string' && hit.value.trim() !== '') {
        return { ok: true, accessToken: hit.value.trim(), source: 'credentials', subscriptionType: null }
      }
    } catch {
      // Ignore credential lookup failure and continue to local file.
    }
  }

  const credFile = options.credentialsFile || join(homedir(), '.claude', '.credentials.json')
  let raw
  try {
    raw = readFileSync(credFile, 'utf8')
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ENOENT' ? 'missing' : 'unreadable' }
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'corrupt' }
  }

  const oauth = parsed?.claudeAiOauth && typeof parsed.claudeAiOauth === 'object' ? parsed.claudeAiOauth : parsed
  const token =
    (typeof oauth?.accessToken === 'string' && oauth.accessToken.trim()) ||
    (typeof oauth?.access_token === 'string' && oauth.access_token.trim()) ||
    null

  if (!token) return { ok: false, reason: 'no_access_token' }

  const subscriptionType =
    (typeof oauth?.subscriptionType === 'string' && oauth.subscriptionType.trim()) ||
    (typeof oauth?.rateLimitTier === 'string' && oauth.rateLimitTier.trim()) ||
    null

  const refreshToken =
    (typeof oauth?.refreshToken === 'string' && oauth.refreshToken.trim()) ||
    (typeof oauth?.refresh_token === 'string' && oauth.refresh_token.trim()) ||
    null
  const expiresAt = typeof oauth?.expiresAt === 'number' && Number.isFinite(oauth.expiresAt) ? oauth.expiresAt : null
  const scopes = Array.isArray(oauth?.scopes) ? oauth.scopes.filter((s) => typeof s === 'string' && s) : null

  return {
    ok: true,
    accessToken: token,
    source: 'file',
    subscriptionType,
    refreshToken,
    expiresAt,
    scopes,
    credentialsFile: credFile,
  }
}

// 認証情報ファイルの OAuth 部分を、他のフィールドを保ったまま原子的に書き換える。
function writeRefreshedCredentials(credFile, update) {
  const parsed = JSON.parse(readFileSync(credFile, 'utf8'))
  const nested = parsed?.claudeAiOauth && typeof parsed.claudeAiOauth === 'object'
  const oauth = nested ? parsed.claudeAiOauth : parsed
  oauth.accessToken = update.accessToken
  if (update.refreshToken) oauth.refreshToken = update.refreshToken
  if (update.expiresAt) oauth.expiresAt = update.expiresAt
  if (update.scopes && update.scopes.length > 0) oauth.scopes = update.scopes
  const tmp = `${credFile}.dsh-usage-limits.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(parsed), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, credFile)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch {
      // ignore
    }
    throw err
  }
}

/**
 * リフレッシュトークンでアクセストークンを更新し、Claude Code と共有の認証情報ファイルへ書き戻す。
 * リフレッシュトークンはローテーションされるため、書き戻さないと Claude Code 側が再ログインを要求する。
 * 戻り値: 成功時は更新後の creds、失敗時は null。
 */
export async function refreshClaudeOAuthToken(creds, options = {}) {
  if (!creds || creds.source !== 'file' || !creds.refreshToken || !creds.credentialsFile) return null
  const key = creds.credentialsFile
  const running = inflightRefresh.get(key)
  if (running) return running
  const task = (async () => {
    const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
    const tokenUrl = options.tokenUrl || DEFAULT_TOKEN_URL
    const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : 15000
    const nowFn = typeof options.nowFn === 'function' ? options.nowFn : Date.now

    // 直前に Claude Code 本体が更新済みなら、そのトークンを使う（二重消費を避ける）。
    const latest = await readClaudeOAuthToken({ ...options, env: {}, credentials: undefined, credentialsFile: key })
    if (latest.ok && latest.refreshToken && latest.refreshToken !== creds.refreshToken) {
      if (latest.expiresAt === null || latest.expiresAt > nowFn() + REFRESH_SKEW_MS) return latest
      creds = latest
    }

    const scopes = creds.scopes && creds.scopes.length > 0 ? creds.scopes : DEFAULT_SCOPES
    let response
    try {
      response = await fetchImpl(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'refresh_token',
          refresh_token: creds.refreshToken,
          client_id: CLAUDE_CODE_CLIENT_ID,
          scope: scopes.join(' '),
        }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      return null
    }
    if (!response || response.status !== 200) {
      // 失敗の間に Claude Code 本体が更新していれば、そちらを採用する。
      const after = await readClaudeOAuthToken({ ...options, env: {}, credentials: undefined, credentialsFile: key })
      if (after.ok && after.accessToken !== creds.accessToken) return after
      return null
    }
    let body
    try {
      body = await response.json()
    } catch {
      return null
    }
    const accessToken = typeof body?.access_token === 'string' ? body.access_token.trim() : ''
    if (!accessToken) return null
    const refreshToken = typeof body.refresh_token === 'string' && body.refresh_token.trim() ? body.refresh_token.trim() : creds.refreshToken
    const expiresAt =
      typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? nowFn() + body.expires_in * 1000 : null
    const grantedScopes = typeof body.scope === 'string' && body.scope.trim() ? body.scope.trim().split(/\s+/) : null
    try {
      writeRefreshedCredentials(key, { accessToken, refreshToken, expiresAt, scopes: grantedScopes })
    } catch {
      // 書き戻せなくても今回の取得には新トークンを使う。
    }
    return { ...creds, accessToken, refreshToken, expiresAt: expiresAt ?? creds.expiresAt, scopes: grantedScopes || creds.scopes }
  })()
  inflightRefresh.set(key, task)
  try {
    return await task
  } finally {
    inflightRefresh.delete(key)
  }
}

export function parseClaudeUsage(payload, fallbackPlan = null) {
  const data = payload && typeof payload === 'object' ? payload : {}
  const windows = []

  const addWindow = (node, id, label, group = 'primary') => {
    if (!node || typeof node !== 'object') return
    const used = clampPct(node.utilization)
    if (used === null) return
    const remaining = clampPct(100 - used)
    const resetsAt = typeof node.resets_at === 'string' && node.resets_at.trim() !== '' ? node.resets_at.trim() : null
    windows.push({
      id,
      label,
      group,
      usedPercent: used,
      remainingPercent: remaining,
      resetsAt,
    })
  }

  addWindow(data.five_hour, '5h', '5h', 'primary')
  addWindow(data.seven_day, '7d', 'weekly', 'primary')
  addWindow(data.seven_day_sonnet, '7d-sonnet', 'Sonnet (7d)', 'partner')
  addWindow(data.seven_day_opus, '7d-opus', 'Opus (7d)', 'partner')

  let spend = null
  if (data.extra_usage && typeof data.extra_usage === 'object' && data.extra_usage.is_enabled === true) {
    const usedCredits = typeof data.extra_usage.used_credits === 'number' ? data.extra_usage.used_credits : null
    const limitCredits = typeof data.extra_usage.monthly_limit === 'number' ? data.extra_usage.monthly_limit : null
    if (usedCredits !== null) {
      spend = { amount: usedCredits / 100, currency: 'USD' }
    }
    if (usedCredits !== null && limitCredits !== null && limitCredits > 0) {
      const usedPct = clampPct((usedCredits / limitCredits) * 100)
      windows.push({
        id: 'extra-usage',
        label: 'Extra usage',
        group: 'budget',
        usedPercent: usedPct,
        remainingPercent: usedPct === null ? null : clampPct(100 - usedPct),
        used: usedCredits / 100,
        total: limitCredits / 100,
        unit: 'USD',
        resetsAt: null,
      })
    }
  }

  const exhausted = windows.some((w) => w.group === 'primary' && w.remainingPercent !== null && w.remainingPercent <= 0)
  return {
    plan: fallbackPlan || null,
    windows,
    spend,
    exhausted,
  }
}

export async function fetchClaudeQuota(options = {}) {
  const nowMs = typeof options.now === 'number' ? options.now : Date.now()
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch
  const usageUrl = options.usageUrl || DEFAULT_USAGE_URL
  const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_TIMEOUT_MS

  const initialCreds = await readClaudeOAuthToken(options)
  if (!initialCreds.ok) {
    return {
      id: 'claude',
      enabled: true,
      status: 'unconfigured',
      source: 'none',
      plan: null,
      fetchedAt: nowMs,
      stale: false,
      windows: [],
      credits: null,
      spend: null,
      meta: {
        dashboardUrl: 'https://claude.ai/settings/usage',
        authFound: false,
      },
      error: {
        code: 'NO_CLAUDE_AUTH',
        message: 'Claude Code OAuth credentials (~/.claude/.credentials.json) were not found. Run `claude login` once installed.',
      },
    }
  }

  const refreshOptions = { ...options, fetchImpl, nowFn: () => nowMs }
  let creds = initialCreds
  // アクセストークン（約8時間で失効）が切れている／切れかけなら、先にリフレッシュする。
  if (creds.expiresAt !== null && creds.expiresAt !== undefined && creds.expiresAt <= nowMs + REFRESH_SKEW_MS) {
    const refreshed = await refreshClaudeOAuthToken(creds, refreshOptions)
    if (refreshed) creds = refreshed
  }

  const requestUsage = (token) =>
    fetchImpl(usageUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        'anthropic-beta': 'oauth-2025-04-20',
        'User-Agent': 'claude-code/2.0',
      },
      signal: AbortSignal.timeout(timeoutMs),
    })

  let response
  try {
    response = await requestUsage(creds.accessToken)
    if (response.status === 401 || response.status === 403) {
      const refreshed = await refreshClaudeOAuthToken(creds, refreshOptions)
      if (refreshed && refreshed.accessToken !== creds.accessToken) {
        creds = refreshed
        response = await requestUsage(creds.accessToken)
      }
    }
  } catch (err) {
    return {
      id: 'claude',
      enabled: true,
      status: 'error',
      source: 'api',
      plan: creds.subscriptionType,
      fetchedAt: nowMs,
      stale: false,
      windows: [],
      credits: null,
      spend: null,
      meta: {
        dashboardUrl: 'https://claude.ai/settings/usage',
        authFound: true,
      },
      error: {
        code: 'NETWORK_ERROR',
        message: err instanceof Error ? err.message : 'Network error while querying Claude usage.',
      },
    }
  }

  if (response.status === 401 || response.status === 403) {
    return {
      id: 'claude',
      enabled: true,
      status: 'auth_expired',
      source: 'api',
      plan: creds.subscriptionType,
      fetchedAt: nowMs,
      stale: false,
      windows: [],
      credits: null,
      spend: null,
      meta: {
        dashboardUrl: 'https://claude.ai/settings/usage',
        authFound: true,
      },
      error: {
        code: 'AUTH_EXPIRED',
        message: `Claude usage endpoint returned HTTP ${response.status}. Run \`claude login\` to refresh credentials.`,
      },
    }
  }

  if (response.status === 429) {
    return {
      id: 'claude',
      enabled: true,
      status: 'rate_limited',
      source: 'api',
      plan: creds.subscriptionType,
      fetchedAt: nowMs,
      stale: false,
      windows: [],
      credits: null,
      spend: null,
      meta: {
        dashboardUrl: 'https://claude.ai/settings/usage',
        authFound: true,
      },
      retryAfterMs: readRetryAfterMs(response, nowMs),
      error: {
        code: 'RATE_LIMITED',
        message: 'Claude usage endpoint rate-limited the request (HTTP 429).',
      },
    }
  }

  if (!response.ok) {
    return {
      id: 'claude',
      enabled: true,
      status: 'error',
      source: 'api',
      plan: creds.subscriptionType,
      fetchedAt: nowMs,
      stale: false,
      windows: [],
      credits: null,
      spend: null,
      meta: {
        dashboardUrl: 'https://claude.ai/settings/usage',
        authFound: true,
      },
      error: {
        code: 'HTTP_ERROR',
        message: `Claude usage endpoint returned HTTP ${response.status}.`,
      },
    }
  }

  let body
  try {
    body = await response.json()
  } catch {
    return {
      id: 'claude',
      enabled: true,
      status: 'error',
      source: 'api',
      plan: creds.subscriptionType,
      fetchedAt: nowMs,
      stale: false,
      windows: [],
      credits: null,
      spend: null,
      meta: {
        dashboardUrl: 'https://claude.ai/settings/usage',
        authFound: true,
      },
      error: {
        code: 'INVALID_JSON',
        message: 'Claude usage endpoint returned a non-JSON response.',
      },
    }
  }

  const parsed = parseClaudeUsage(body, creds.subscriptionType)
  return {
    id: 'claude',
    enabled: true,
    status: parsed.exhausted ? 'rate_limited' : 'ok',
    source: 'api',
    plan: parsed.plan,
    fetchedAt: nowMs,
    stale: false,
    windows: parsed.windows,
    credits: null,
    spend: parsed.spend,
    meta: {
      dashboardUrl: 'https://claude.ai/settings/usage',
      authFound: true,
    },
    error: null,
  }
}
