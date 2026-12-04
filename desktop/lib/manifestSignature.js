'use strict'

const crypto = require('crypto')

const SIGNATURE_ALG = 'ed25519'
const PAYLOAD_DOMAIN = 'flowcube-desktop-manifest-v1'

/**
 * 规范化待签名清单摘要文本。
 * 绑定 version、sha256、filename 三个核心字段，避免攻击者替换安装包或回滚版本。
 */
function canonicalManifestSigningPayload({ version, sha256, filename }) {
  const normalizedVersion = typeof version === 'string' ? version.trim() : ''
  const normalizedSha256 = typeof sha256 === 'string' ? sha256.trim().toLowerCase() : ''
  const normalizedFilename = typeof filename === 'string' ? filename.trim() : ''
  if (!normalizedVersion || !/^[a-f0-9]{64}$/.test(normalizedSha256) || !normalizedFilename) {
    throw new Error('更新清单缺少签名所需字段（version / sha256 / filename）')
  }
  return `${PAYLOAD_DOMAIN}\nversion=${normalizedVersion}\nsha256=${normalizedSha256}\nfilename=${normalizedFilename}\n`
}

/**
 * 支持直接 PEM 文本或 Base64 编码的 PEM（便于 GitHub Secrets / 环境变量单行存储）。
 */
function normalizePemKey(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.includes('-----BEGIN ')) {
    return trimmed.replace(/\\n/g, '\n')
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8').trim()
    if (decoded.includes('-----BEGIN ')) return decoded
  } catch {
    /* invalid base64 */
  }
  return ''
}

function signManifestPayload(manifest, privateKeyInput) {
  const pem = normalizePemKey(privateKeyInput)
  if (!pem) throw new Error('无效的 Ed25519 私钥 PEM')
  const payload = canonicalManifestSigningPayload(manifest)
  const key = crypto.createPrivateKey(pem)
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`更新清单签名仅支持 Ed25519 密钥，收到 ${key.asymmetricKeyType || 'unknown'}`)
  }
  const signature = crypto.sign(null, Buffer.from(payload, 'utf8'), key).toString('base64')
  return { signature, signatureAlg: SIGNATURE_ALG }
}

function verifyManifestSignature(manifest, publicKeyInput) {
  const pem = normalizePemKey(publicKeyInput)
  if (!pem) return false
  if (!manifest || typeof manifest !== 'object') return false
  const alg = typeof manifest.signatureAlg === 'string' ? manifest.signatureAlg.trim().toLowerCase() : ''
  const sig = typeof manifest.signature === 'string' ? manifest.signature.trim() : ''
  if (alg !== SIGNATURE_ALG || !/^[A-Za-z0-9+/]+={0,2}$/.test(sig)) return false
  let payload
  try {
    payload = canonicalManifestSigningPayload(manifest)
  } catch {
    return false
  }
  try {
    const key = crypto.createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') return false
    const sigBuf = Buffer.from(sig, 'base64')
    if (sigBuf.length !== 64) return false
    return crypto.verify(null, Buffer.from(payload, 'utf8'), key, sigBuf)
  } catch {
    return false
  }
}

function generateManifestKeyPair() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

module.exports = {
  SIGNATURE_ALG,
  PAYLOAD_DOMAIN,
  canonicalManifestSigningPayload,
  normalizePemKey,
  signManifestPayload,
  verifyManifestSignature,
  generateManifestKeyPair,
}
