'use strict'

const { createPublicKey } = require('node:crypto')

// mysql2 的首次认证和缓存失效后都要使用由可信通道取得的服务端公钥。
// 没有预置公钥时保留驱动默认行为，禁止通过未验证的 TCP 连接临时取钥。
function mysqlAuth(env = process.env) {
  const value = env.DB_SERVER_PUBLIC_KEY_BASE64
  if (!value) return {}
  try {
    // 官方 MySQL 8 镜像生成的 PEM 文件可在末尾带一个 NUL。
    const bytes = Buffer.from(value, 'base64')
    if (bytes.toString('base64') !== value) throw Error()
    const pem = bytes.toString('utf8').replace(/\0$/, '').trim()
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+\r?\n-----END PUBLIC KEY-----$/.test(pem)) throw Error()
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'rsa' || key.asymmetricKeyDetails.modulusLength < 2048) throw Error()
    return { serverPublicKey: key.export({ type: 'spki', format: 'pem' }) }
  } catch {
    throw new Error('数据库认证公钥格式无效，请核对 MySQL 实例提供的 RSA 公钥')
  }
}

module.exports = { mysqlAuth }
