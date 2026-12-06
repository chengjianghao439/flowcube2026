export function createRequestKey(prefix = 'req') {
  const random = typeof globalThis.crypto?.randomUUID === 'function'
    ? globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 10)
  return `${prefix}-${Date.now()}-${random}`
}

export function withRequestKeyHeaders(requestKey: string, headers: Record<string, string> = {}) {
  return {
    ...headers,
    'X-Request-Key': requestKey,
  }
}
