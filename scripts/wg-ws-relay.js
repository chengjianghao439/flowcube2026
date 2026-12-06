#!/usr/bin/env node
'use strict'

/**
 * 生产发布 WireGuard over HTTPS WebSocket 零依赖桥接器（Node 22 标准库）。
 *
 * 设计边界：
 * - 外层走 TLS 443 WebSocket（Caddy 反代到本机 127.0.0.1:15182），避开跨境 UDP 51820 丢包；
 * - 升级阶段先用双方已有的 WireGuard X25519 密钥对派生 HMAC-SHA256 做零知识预认证（防探测 + 防重放），
 *   任何未授权请求直接返回 404，不触达内核 WireGuard 与 sshd；
 * - 内层原封不动转发合法 WireGuard 报文（32–1500 字节，type 1..4）到内核 flowcube-wg，
 *   保留原有的三端独立 peer IP（10.203.85.11/.12/.13）、nftables 22 端口隔离与 SSH 主机公钥钉死。
 */

const crypto = require('node:crypto')
const dgram = require('node:dgram')
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const net = require('node:net')
const path = require('node:path')
const tls = require('node:tls')
const { execFile, execFileSync } = require('node:child_process')

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex')
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex')
const WG_KEY_RE = /^[A-Za-z0-9+/]{43}=$/
const NONCE_RE = /^[0-9a-f]{32}$/
const HMAC_RE = /^[0-9a-f]{64}$/

const MAX_FRAME_PAYLOAD = 2048
const MAX_SOCKET_BUFFERED = 4 * 1024 * 1024
const MAX_ACTIVE_CLIENTS = 32
const MAX_NONCE_CACHE = 10000
const AUTH_WINDOW_SEC = 60
const NONCE_TTL_MS = 150 * 1000
const CLIENT_PING_INTERVAL_MS = 20 * 1000
const CLIENT_IDLE_TIMEOUT_MS = 65 * 1000
const SERVER_IDLE_TIMEOUT_MS = 90 * 1000
const INITIAL_CONNECT_TIMEOUT_MS = 12 * 1000

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) throw new Error(`未知参数: ${arg}`)
    const key = arg.slice(2)
    const val = argv[i + 1]
    if (val === undefined || val.startsWith('--')) throw new Error(`参数缺少取值: ${arg}`)
    out[key] = val
    i++
  }
  return out
}

function parseWgKeyBase64(b64, label) {
  const trimmed = String(b64 || '').trim()
  if (!WG_KEY_RE.test(trimmed)) throw new Error(`${label}格式无效`)
  const raw = Buffer.from(trimmed, 'base64')
  if (raw.length !== 32) throw new Error(`${label}长度无效`)
  return { b64: trimmed, raw }
}

function readPrivateKeyRaw(filePath) {
  const content = fs.readFileSync(filePath, 'utf8').trim()
  const { raw } = parseWgKeyBase64(content, 'WireGuard 私钥')
  return raw
}

function privateKeyObjectFromRaw(rawPriv) {
  const der = Buffer.concat([PKCS8_X25519_PREFIX, rawPriv])
  try {
    return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  } finally {
    der.fill(0)
  }
}

function publicKeyObjectFromRaw(rawPub) {
  return crypto.createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, rawPub]),
    format: 'der',
    type: 'spki',
  })
}

function derivePublicKeyBase64(privKeyObj) {
  const spki = crypto.createPublicKey(privKeyObj).export({ format: 'der', type: 'spki' })
  return spki.subarray(spki.length - 32).toString('base64')
}

function derivePeerAuthKey(privKeyObj, peerPubB64) {
  const { raw: peerRaw } = parseWgKeyBase64(peerPubB64, 'WireGuard 公钥')
  const shared = crypto.diffieHellman({
    privateKey: privKeyObj,
    publicKey: publicKeyObjectFromRaw(peerRaw),
  })
  try {
    let nonZero = 0
    for (let i = 0; i < shared.length; i++) nonZero |= shared[i]
    if (nonZero === 0) throw new Error('拒绝低阶 X25519 公钥')
    return crypto.createHmac('sha256', shared).update('flowcube-wg-ws-auth-v1').digest()
  } finally {
    shared.fill(0)
  }
}

function computeUpgradeHmacHex(authKey, urlPath, peerPubB64, timestampSec, nonceHex) {
  return crypto
    .createHmac('sha256', authKey)
    .update(`flowcube-wg-ws-v1\n${urlPath}\n${peerPubB64}\n${timestampSec}\n${nonceHex}`)
    .digest('hex')
}

function isWireGuardPacket(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 32 || buf.length > 1500) return false
  const type = buf[0]
  if (type === 1) return buf.length === 148
  if (type === 2) return buf.length === 92
  if (type === 3) return buf.length === 64
  if (type === 4) return buf.length >= 32
  return false
}

function encodeWsFrame(opcode, payload, maskClient) {
  const len = payload.length
  const maskBit = maskClient ? 0x80 : 0x00
  let headerLen = len < 126 ? 2 : 4
  if (maskClient) headerLen += 4
  const out = Buffer.allocUnsafe(headerLen + len)
  out[0] = 0x80 | (opcode & 0x0f)
  let offset = 2
  if (len < 126) {
    out[1] = maskBit | len
  } else {
    out[1] = maskBit | 126
    out.writeUInt16BE(len, 2)
    offset = 4
  }
  if (maskClient) {
    const mask = crypto.randomBytes(4)
    mask.copy(out, offset)
    offset += 4
    for (let i = 0; i < len; i++) {
      out[offset + i] = payload[i] ^ mask[i & 3]
    }
  } else if (len > 0) {
    payload.copy(out, offset)
  }
  return out
}

function createWsFrameDecoder({ expectMasked, onBinary, onPing, onPong, onClose, onProtocolError }) {
  let buffer = Buffer.alloc(0)
  let fragChunks = null
  let fragTotal = 0

  return function pushChunk(chunk) {
    if (!chunk || chunk.length === 0) return
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk])

    while (buffer.length >= 2) {
      const b0 = buffer[0]
      const b1 = buffer[1]
      const fin = (b0 & 0x80) !== 0
      const rsv = b0 & 0x70
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let payloadLen = b1 & 0x7f

      if (rsv !== 0 || masked !== expectMasked) {
        onProtocolError('WebSocket 帧头标志非法')
        return
      }
      let pos = 2
      if (payloadLen === 126) {
        if (buffer.length < 4) return
        payloadLen = buffer.readUInt16BE(2)
        pos = 4
      } else if (payloadLen === 127) {
        onProtocolError('拒绝超大 WebSocket 帧')
        return
      }
      if (payloadLen > MAX_FRAME_PAYLOAD) {
        onProtocolError('WebSocket 负载超出上限')
        return
      }
      let mask = null
      if (masked) {
        if (buffer.length < pos + 4) return
        mask = buffer.subarray(pos, pos + 4)
        pos += 4
      }
      if (buffer.length < pos + payloadLen) return

      const payload = Buffer.allocUnsafe(payloadLen)
      buffer.copy(payload, 0, pos, pos + payloadLen)
      buffer = buffer.subarray(pos + payloadLen)

      if (mask) {
        for (let i = 0; i < payloadLen; i++) {
          payload[i] ^= mask[i & 3]
        }
      }

      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          onProtocolError('控制帧格式非法')
          return
        }
        if (opcode === 0x8) {
          onClose()
          return
        }
        if (opcode === 0x9) onPing(payload)
        else if (opcode === 0xa) onPong(payload)
        else {
          onProtocolError('未知控制帧')
          return
        }
        continue
      }

      if (opcode === 0x2) {
        if (fragChunks !== null) {
          onProtocolError('分片未结束时收到新数据帧')
          return
        }
        if (fin) {
          onBinary(payload)
        } else {
          fragChunks = [payload]
          fragTotal = payload.length
        }
      } else if (opcode === 0x0) {
        if (fragChunks === null) {
          onProtocolError('意外的分片续帧')
          return
        }
        fragTotal += payload.length
        if (fragTotal > MAX_FRAME_PAYLOAD) {
          onProtocolError('分片重组超出上限')
          return
        }
        fragChunks.push(payload)
        if (fin) {
          const full = Buffer.concat(fragChunks, fragTotal)
          fragChunks = null
          fragTotal = 0
          onBinary(full)
        }
      } else {
        onProtocolError('仅允许二进制数据帧')
        return
      }
    }
  }
}

function writeReadyFileAtomic(filePath, content) {
  if (!filePath) return
  const tmp = `${filePath}.tmp.${process.pid}`
  fs.writeFileSync(tmp, content, { mode: 0o644 })
  fs.renameSync(tmp, filePath)
}

function rejectHttp404(socket) {
  socket.on('error', () => {})
  try {
    socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
    const kill = setTimeout(() => {
      try { socket.destroy() } catch { /* ignore */ }
    }, 2000)
    kill.unref()
  } catch {
    try { socket.destroy() } catch { /* ignore */ }
  }
}

function startServer(opts) {
  const listenHost = opts['listen-host'] || '127.0.0.1'
  if (listenHost !== '127.0.0.1' && listenHost !== '::1') {
    throw new Error('服务端仅允许监听回环地址 127.0.0.1 或 ::1')
  }
  const listenPort = Number(opts['listen-port'] ?? '15182')
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error('listen-port 无效')
  }
  const expectedPath = opts.path || '/_ops/wg-tunnel'
  if (!/^\/[A-Za-z0-9/_-]+$/.test(expectedPath)) throw new Error('path 格式无效')
  const wgHost = opts['wg-host'] || '127.0.0.1'
  const wgPort = Number(opts['wg-port'] ?? '51820')
  if (!Number.isInteger(wgPort) || wgPort < 1 || wgPort > 65535) throw new Error('wg-port 无效')
  const wgInterface = opts['wg-interface'] || 'flowcube-wg'

  let serverPrivObj
  if (opts['server-private-key-file']) {
    const raw = readPrivateKeyRaw(opts['server-private-key-file'])
    try {
      serverPrivObj = privateKeyObjectFromRaw(raw)
    } finally {
      raw.fill(0)
    }
  } else {
    const out = execFileSync('wg', ['show', wgInterface, 'private-key'], { encoding: 'utf8' }).trim()
    const { raw } = parseWgKeyBase64(out, 'wg 接口私钥')
    try {
      serverPrivObj = privateKeyObjectFromRaw(raw)
    } finally {
      raw.fill(0)
    }
  }

  let peerAuthKeys = new Map()
  let lastPeerRefreshAt = 0

  function loadPeers() {
    const next = new Map()
    const list = opts['allowed-peers']
      ? opts['allowed-peers'].split(',').map(s => s.trim()).filter(Boolean)
      : execFileSync('wg', ['show', wgInterface, 'peers'], { encoding: 'utf8', timeout: 3000 })
        .split(/\s+/)
        .map(s => s.trim())
        .filter(Boolean)
    for (const pub of list) {
      next.set(pub, derivePeerAuthKey(serverPrivObj, pub))
    }
    peerAuthKeys = next
    lastPeerRefreshAt = Date.now()
  }
  let peerRefreshInFlight = false
  function refreshPeersAsync() {
    if (peerRefreshInFlight || opts['allowed-peers']) return
    peerRefreshInFlight = true
    lastPeerRefreshAt = Date.now()
    execFile('wg', ['show', wgInterface, 'peers'], { encoding: 'utf8', timeout: 3000 }, (err, stdout) => {
      peerRefreshInFlight = false
      if (err) return
      try {
        const next = new Map()
        for (const pub of String(stdout || '').split(/\s+/).map(s => s.trim()).filter(Boolean)) {
          next.set(pub, derivePeerAuthKey(serverPrivObj, pub))
        }
        peerAuthKeys = next
      } catch {
        // 保留既有已加载集合
      }
    })
  }
  loadPeers()

  const seenNonces = new Map()
  function checkAndRecordNonce(nonce) {
    const now = Date.now()
    if (seenNonces.size >= MAX_NONCE_CACHE) {
      for (const [k, exp] of seenNonces) {
        if (exp <= now) seenNonces.delete(k)
      }
      if (seenNonces.size >= MAX_NONCE_CACHE) return false
    }
    const existing = seenNonces.get(nonce)
    if (existing !== undefined && existing > now) return false
    seenNonces.set(nonce, now + NONCE_TTL_MS)
    return true
  }

  const activeSessions = new Set()

  const createHttpServer = opts['tls-cert-file']
    ? () => https.createServer({
      cert: fs.readFileSync(opts['tls-cert-file']),
      key: fs.readFileSync(opts['tls-key-file']),
    })
    : () => http.createServer()

  const server = createHttpServer()
  server.on('clientError', (_err, socket) => {
    if (socket) {
      socket.on('error', () => {})
      try { socket.destroy() } catch { /* ignore */ }
    }
  })
  server.on('tlsClientError', (_err, socket) => {
    if (socket) {
      socket.on('error', () => {})
      try { socket.destroy() } catch { /* ignore */ }
    }
  })
  server.on('request', (_req, res) => {
    res.writeHead(404, { 'Content-Length': '0', Connection: 'close' })
    res.end()
  })

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    if (activeSessions.size >= MAX_ACTIVE_CLIENTS) {
      rejectHttp404(socket)
      return
    }
    if (req.method !== 'GET' || req.url !== expectedPath) {
      rejectHttp404(socket)
      return
    }
    const upgradeHdr = String(req.headers.upgrade || '').toLowerCase()
    const wsVersion = String(req.headers['sec-websocket-version'] || '').trim()
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim()
    if (upgradeHdr !== 'websocket' || wsVersion !== '13' || Buffer.from(wsKey, 'base64').length !== 16) {
      rejectHttp404(socket)
      return
    }

    const peerPub = String(req.headers['x-flowcube-wg-peer'] || '').trim()
    const tsStr = String(req.headers['x-flowcube-wg-timestamp'] || '').trim()
    const nonce = String(req.headers['x-flowcube-wg-nonce'] || '').trim()
    const authHex = String(req.headers['x-flowcube-wg-auth'] || '').trim()

    if (!WG_KEY_RE.test(peerPub) || !/^[0-9]{10,12}$/.test(tsStr) || !NONCE_RE.test(nonce) || !HMAC_RE.test(authHex)) {
      rejectHttp404(socket)
      return
    }
    const tsSec = Number(tsStr)
    const nowSec = Math.floor(Date.now() / 1000)
    if (!Number.isSafeInteger(tsSec) || Math.abs(nowSec - tsSec) > AUTH_WINDOW_SEC) {
      rejectHttp404(socket)
      return
    }

    let authKey = peerAuthKeys.get(peerPub)
    if (!authKey && !opts['allowed-peers'] && Date.now() - lastPeerRefreshAt > 30000) {
      // 异步刷新 peer 集合，严禁在升级请求热路径用 execFileSync 阻塞单线程事件循环
      refreshPeersAsync()
    }
    if (!authKey) {
      rejectHttp404(socket)
      return
    }

    const expectedHmac = Buffer.from(computeUpgradeHmacHex(authKey, expectedPath, peerPub, tsSec, nonce), 'hex')
    const providedHmac = Buffer.from(authHex, 'hex')
    if (providedHmac.length !== expectedHmac.length || !crypto.timingSafeEqual(providedHmac, expectedHmac)) {
      rejectHttp404(socket)
      return
    }
    if (!checkAndRecordNonce(nonce)) {
      rejectHttp404(socket)
      return
    }

    const udp = dgram.createSocket('udp4')
    let closed = false
    let lastActivityAt = Date.now()

    const closeSession = () => {
      if (closed) return
      closed = true
      clearInterval(watchdog)
      activeSessions.delete(closeSession)
      try { udp.close() } catch { /* ignore */ }
      try { socket.destroy() } catch { /* ignore */ }
    }

    const watchdog = setInterval(() => {
      if (Date.now() - lastActivityAt > SERVER_IDLE_TIMEOUT_MS) closeSession()
    }, 15000)
    watchdog.unref()

    activeSessions.add(closeSession)
    socket.setNoDelay(true)
    socket.on('error', closeSession)
    socket.on('close', closeSession)
    socket.on('end', closeSession)
    udp.on('error', closeSession)

    udp.on('message', (msg, rinfo) => {
      if (closed) return
      if (rinfo.port !== wgPort) return
      if (!isWireGuardPacket(msg)) return
      if (socket.writableLength > MAX_SOCKET_BUFFERED) return
      lastActivityAt = Date.now()
      try {
        socket.write(encodeWsFrame(0x2, msg, false))
      } catch {
        closeSession()
      }
    })

    const decode = createWsFrameDecoder({
      expectMasked: true,
      onBinary(payload) {
        lastActivityAt = Date.now()
        if (!isWireGuardPacket(payload) || closed) return
        udp.send(payload, wgPort, wgHost)
      },
      onPing(payload) {
        lastActivityAt = Date.now()
        if (closed) return
        try {
          socket.write(encodeWsFrame(0xa, payload, false))
        } catch {
          closeSession()
        }
      },
      onPong() {
        lastActivityAt = Date.now()
      },
      onClose: closeSession,
      onProtocolError: closeSession,
    })

    udp.bind(0, wgHost, () => {
      if (closed) return
      const accept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64')
      try {
        socket.write(
          'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
        )
      } catch {
        closeSession()
        return
      }
      if (head && head.length > 0) decode(head)
      socket.on('data', decode)
    })
  })

  server.listen(listenPort, listenHost, () => {
    const addr = server.address()
    writeReadyFileAtomic(opts['ready-file'], `${addr.port}\n`)
  })

  const shutdown = () => {
    for (const close of [...activeSessions]) close()
    const forceExit = setTimeout(() => process.exit(0), 5000)
    forceExit.unref()
    server.close(() => process.exit(0))
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

function startClient(opts) {
  const rawUrl = String(opts.url || '').trim()
  let parsedUrl
  try {
    parsedUrl = new URL(rawUrl)
  } catch {
    throw new Error('WSS 隧道地址无效')
  }
  if (
    parsedUrl.protocol !== 'wss:' ||
    !parsedUrl.hostname ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash ||
    !/^\/[A-Za-z0-9/_-]+$/.test(parsedUrl.pathname)
  ) {
    throw new Error('发布隧道地址必须为无查询参数的 wss:// 路径')
  }

  const listenHost = opts['listen-host'] || '127.0.0.1'
  if (listenHost !== '127.0.0.1') throw new Error('客户端仅允许监听 127.0.0.1')
  const listenPort = Number(opts['listen-port'] ?? '0')
  if (!Number.isInteger(listenPort) || listenPort < 0 || listenPort > 65535) {
    throw new Error('listen-port 无效')
  }

  const rawPriv = readPrivateKeyRaw(opts['private-key-file'])
  let clientPubB64
  let authKey
  try {
    const privObj = privateKeyObjectFromRaw(rawPriv)
    clientPubB64 = derivePublicKeyBase64(privObj)
    authKey = derivePeerAuthKey(privObj, opts['server-public-key'])
  } finally {
    rawPriv.fill(0)
  }

  const targetHost = parsedUrl.hostname
  const targetPort = parsedUrl.port ? Number(parsedUrl.port) : 443
  const targetPath = parsedUrl.pathname
  const hostHeader = parsedUrl.port ? `${targetHost}:${targetPort}` : targetHost

  const udp = dgram.createSocket('udp4')
  udp.on('error', err => {
    if (!initialReady) failInitial(err && err.message ? err.message : '本地 UDP 错误')
  })
  let wgLocalClientPort = 0
  let activeWs = null
  let initialReady = false
  let shuttingDown = false
  let reconnectTimer = null
  let reconnectDelayMs = 250
  const pendingOutbound = []

  function enqueueOutbound(pkt) {
    const now = Date.now()
    while (pendingOutbound.length > 0 && now - pendingOutbound[0].at > 5000) {
      pendingOutbound.shift()
    }
    if (pendingOutbound.length >= 32) pendingOutbound.shift()
    pendingOutbound.push({ pkt: Buffer.from(pkt), at: now })
  }

  udp.on('message', (msg, rinfo) => {
    if (rinfo.address !== '127.0.0.1') return
    if (!isWireGuardPacket(msg)) return
    wgLocalClientPort = rinfo.port
    if (activeWs && activeWs.writableLength <= MAX_SOCKET_BUFFERED) {
      try {
        activeWs.write(encodeWsFrame(0x2, msg, true))
      } catch {
        activeWs.destroy()
      }
    } else {
      enqueueOutbound(msg)
    }
  })

  function scheduleReconnect() {
    if (shuttingDown || reconnectTimer) return
    const wait = reconnectDelayMs
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 2000)
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null
      connectOnce()
    }, wait)
  }

  function failInitial(reason) {
    console.error(`发布隧道 WSS 握手失败: ${reason}`)
    try { udp.close() } catch { /* ignore */ }
    process.exit(1)
  }

  function connectOnce() {
    if (shuttingDown) return
    const secKey = crypto.randomBytes(16).toString('base64')
    const expectedAccept = crypto.createHash('sha1').update(secKey + WS_GUID).digest('base64')
    const tsSec = Math.floor(Date.now() / 1000)
    const nonce = crypto.randomBytes(16).toString('hex')
    const authHex = computeUpgradeHmacHex(authKey, targetPath, clientPubB64, tsSec, nonce)

    const tlsOpts = {
      host: targetHost,
      port: targetPort,
      rejectUnauthorized: true,
      ALPNProtocols: ['http/1.1'],
    }
    if (net.isIP(targetHost) === 0) {
      tlsOpts.servername = targetHost
    }
    const sock = tls.connect(tlsOpts)

    let upgraded = false
    let closed = false
    let lastSeenAt = Date.now()
    let headerBuf = Buffer.alloc(0)
    let pingTimer = null

    const connectDeadline = setTimeout(() => {
      if (!upgraded) {
        cleanupSocket('连接超时')
      }
    }, INITIAL_CONNECT_TIMEOUT_MS)

    function cleanupSocket(errMsg) {
      if (closed) return
      closed = true
      clearTimeout(connectDeadline)
      if (pingTimer) clearInterval(pingTimer)
      if (activeWs === sock) activeWs = null
      try { sock.destroy() } catch { /* ignore */ }
      if (!initialReady) {
        failInitial(errMsg || '连接中断')
        return
      }
      scheduleReconnect()
    }

    sock.setNoDelay(true)
    sock.on('error', err => cleanupSocket(err && err.message ? err.message : 'TLS 错误'))
    sock.on('close', () => cleanupSocket('远端关闭连接'))
    sock.on('end', () => cleanupSocket('远端结束连接'))

    const decode = createWsFrameDecoder({
      expectMasked: false,
      onBinary(payload) {
        lastSeenAt = Date.now()
        if (!isWireGuardPacket(payload) || wgLocalClientPort === 0) return
        udp.send(payload, wgLocalClientPort, '127.0.0.1')
      },
      onPing(payload) {
        lastSeenAt = Date.now()
        try {
          sock.write(encodeWsFrame(0xa, payload, true))
        } catch {
          cleanupSocket('Pong 发送失败')
        }
      },
      onPong() {
        lastSeenAt = Date.now()
      },
      onClose: () => cleanupSocket('收到关闭帧'),
      onProtocolError: msg => cleanupSocket(msg),
    })

    sock.on('secureConnect', () => {
      if (closed) return
      const reqLines = [
        `GET ${targetPath} HTTP/1.1`,
        `Host: ${hostHeader}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${secKey}`,
        'Sec-WebSocket-Version: 13',
        `X-Flowcube-Wg-Peer: ${clientPubB64}`,
        `X-Flowcube-Wg-Timestamp: ${tsSec}`,
        `X-Flowcube-Wg-Nonce: ${nonce}`,
        `X-Flowcube-Wg-Auth: ${authHex}`,
        '',
        '',
      ]
      sock.write(reqLines.join('\r\n'))
    })

    sock.on('data', chunk => {
      if (closed) return
      if (upgraded) {
        decode(chunk)
        return
      }
      headerBuf = headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk])
      if (headerBuf.length > 8192) {
        cleanupSocket('HTTP 响应头过大')
        return
      }
      const endIdx = headerBuf.indexOf('\r\n\r\n')
      if (endIdx === -1) return

      const rawHead = headerBuf.subarray(0, endIdx).toString('latin1')
      const remainder = headerBuf.subarray(endIdx + 4)
      headerBuf = Buffer.alloc(0)

      const lines = rawHead.split('\r\n')
      const statusLine = lines[0] || ''
      if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
        cleanupSocket(`升级被拒绝 (${statusLine.slice(0, 64)})`)
        return
      }
      const hdrs = {}
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i].indexOf(':')
        if (idx > 0) {
          hdrs[lines[i].slice(0, idx).trim().toLowerCase()] = lines[i].slice(idx + 1).trim()
        }
      }
      if (hdrs['sec-websocket-accept'] !== expectedAccept) {
        cleanupSocket('Sec-WebSocket-Accept 校验不匹配')
        return
      }

      clearTimeout(connectDeadline)
      upgraded = true
      reconnectDelayMs = 250
      lastSeenAt = Date.now()
      activeWs = sock

      if (!initialReady) {
        initialReady = true
        writeReadyFileAtomic(opts['ready-file'], `${udp.address().port}\n`)
      }

      const now = Date.now()
      while (pendingOutbound.length > 0) {
        const item = pendingOutbound.shift()
        if (now - item.at <= 5000) {
          sock.write(encodeWsFrame(0x2, item.pkt, true))
        }
      }

      pingTimer = setInterval(() => {
        if (Date.now() - lastSeenAt > CLIENT_IDLE_TIMEOUT_MS) {
          cleanupSocket('心跳超时')
          return
        }
        try {
          sock.write(encodeWsFrame(0x9, Buffer.alloc(0), true))
        } catch {
          cleanupSocket('心跳发送失败')
        }
      }, CLIENT_PING_INTERVAL_MS)
      pingTimer.unref()

      if (remainder.length > 0) decode(remainder)
    })
  }

  udp.bind(listenPort, listenHost, () => {
    connectOnce()
  })

  const shutdown = () => {
    shuttingDown = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    if (activeWs) {
      try { activeWs.destroy() } catch { /* ignore */ }
    }
    try { udp.close() } catch { /* ignore */ }
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.mode === 'server') {
    startServer(opts)
  } else if (opts.mode === 'client') {
    startClient(opts)
  } else {
    throw new Error(`必须指定 --mode server 或 --mode client（收到: ${path.basename(String(opts.mode || ''))}）`)
  }
}

try {
  main()
} catch (err) {
  console.error(err && err.message ? err.message : String(err))
  process.exit(1)
}
