/**
 * プロバイダー別のバックオフ計算（429 / 一時エラー用）。
 * 429 は 5 → 10 → 20 → 30 分（上限）。Retry-After があればそれを優先（上限 30 分）。
 */
export const BACKOFF_BASE_MS = 5 * 60 * 1000
export const BACKOFF_MAX_MS = 30 * 60 * 1000

/** Retry-After ヘッダー（秒数または HTTP 日付）をミリ秒へ。解釈できなければ null。 */
export function parseRetryAfterMs(value, nowMs = Date.now()) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text) return null
  let ms = null
  if (/^\d+(\.\d+)?$/.test(text)) {
    ms = Number(text) * 1000
  } else {
    const at = Date.parse(text)
    if (Number.isFinite(at)) ms = at - nowMs
  }
  if (ms === null || !Number.isFinite(ms)) return null
  return Math.min(BACKOFF_MAX_MS, Math.max(0, Math.round(ms)))
}

/** fetch の Response から Retry-After を読む（headers 無しのモックでも安全）。 */
export function readRetryAfterMs(response, nowMs = Date.now()) {
  try {
    return parseRetryAfterMs(response?.headers?.get?.('retry-after'), nowMs)
  } catch {
    return null
  }
}

/** 連続失敗回数（1 始まり）に対する待ち時間。retryAfterMs があれば優先する。 */
export function computeBackoffMs(failureCount, retryAfterMs = null) {
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.min(BACKOFF_MAX_MS, retryAfterMs)
  }
  const n = Math.max(1, Math.floor(failureCount) || 1)
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (n - 1))
}
