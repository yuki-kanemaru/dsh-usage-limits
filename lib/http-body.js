/**
 * Bounded UTF-8 HTTP request body reader.
 * On overflow, rejects with status 413, stops reading the rest of the body and
 * destroys the request shortly afterwards so the caller can still write a
 * clean HTTP 413 response with Connection: close.
 */
export function readRequestBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    let settled = false
    const chunks = []
    req.on('data', (chunk) => {
      if (settled) return
      size += chunk.length
      if (size > maxBytes) {
        settled = true
        // 読み捨てを続けず受信を止める。413応答を書く猶予のため、
        // 応答完了時に呼び出し側が destroy し、保険として一定時間後にも切断する。
        chunks.length = 0
        req.removeAllListeners('data')
        req.on('error', () => {})
        req.pause()
        const fallback = setTimeout(() => {
          try {
            req.destroy()
          } catch {
            // 切断済み。
          }
        }, 2000)
        fallback.unref?.()
        reject(Object.assign(new Error('Request body too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}
