#!/usr/bin/env node
'use strict'

/**
 * 免费生成 / 校验桌面更新清单 Ed25519 离线签名密钥对（纯 Node 内置 crypto，零费用）。
 *
 * 默认写入本机私有配置目录 ~/.config/flowcube/（不在仓库内，绝不提交私钥）：
 *   - desktop-manifest-ed25519.pem      (0600，私钥，仅用于配置 GitHub Environment Secret)
 *   - desktop-manifest-ed25519.pub.pem  (0644，公钥，用于配置 GitHub Variable 或 desktop/build/update-manifest-pubkey.pem)
 *
 * 用法：
 *   node scripts/keygen-desktop-manifest.js              # 若不存在则生成新密钥对（不覆盖已有）
 *   node scripts/keygen-desktop-manifest.js --verify     # 校验私钥与公钥是否匹配
 *   node scripts/keygen-desktop-manifest.js --out-dir=/path [--force]
 */

const fs = require('fs')
const os = require('os')
const path = require('path')
const crypto = require('crypto')
const {
  generateManifestKeyPair,
  signManifestPayload,
  verifyManifestSignature,
} = require('../desktop/lib/manifestSignature')

const args = process.argv.slice(2)
const outDirArg = args.find(a => a.startsWith('--out-dir='))?.slice('--out-dir='.length)
const pubArg = args.find(a => a.startsWith('--pub='))?.slice('--pub='.length)
const privArg = args.find(a => a.startsWith('--priv='))?.slice('--priv='.length)
const force = args.includes('--force')
const verifyOnly = args.includes('--verify')

const outDir = path.resolve(outDirArg || path.join(os.homedir(), '.config', 'flowcube'))
const privPath = path.resolve(privArg || path.join(outDir, 'desktop-manifest-ed25519.pem'))
const pubPath = path.resolve(pubArg || path.join(outDir, 'desktop-manifest-ed25519.pub.pem'))

function pubKeyFingerprint(pubPem) {
  return crypto.createHash('sha256').update(pubPem.trim(), 'utf8').digest('hex').slice(0, 16)
}

function verifyPair(privateFile, publicFile) {
  if (!fs.existsSync(privateFile)) {
    console.error(`[keygen-desktop-manifest] 私钥文件不存在：${privateFile}`)
    process.exit(1)
  }
  if (!fs.existsSync(publicFile)) {
    console.error(`[keygen-desktop-manifest] 公钥文件不存在：${publicFile}`)
    process.exit(1)
  }
  const privPem = fs.readFileSync(privateFile, 'utf8')
  const pubPem = fs.readFileSync(publicFile, 'utf8')
  const probe = { version: '0.0.1', sha256: '0'.repeat(64), filename: 'FlowCube-Setup-0.0.1.exe' }
  const sig = signManifestPayload(probe, privPem)
  if (!verifyManifestSignature({ ...probe, ...sig }, pubPem)) {
    console.error('[keygen-desktop-manifest] 校验失败：私钥与公钥不匹配')
    process.exit(1)
  }
  console.log(`[keygen-desktop-manifest] 校验通过（公钥指纹 sha256:${pubKeyFingerprint(pubPem)}）`)
}

if (verifyOnly) {
  verifyPair(privPath, pubPath)
  process.exit(0)
}

if (!force && (fs.existsSync(privPath) || fs.existsSync(pubPath))) {
  console.log(`[keygen-desktop-manifest] 检测到已有密钥文件，跳过覆盖：`)
  console.log(`  私钥: ${privPath}`)
  console.log(`  公钥: ${pubPath}`)
  verifyPair(privPath, pubPath)
  process.exit(0)
}

fs.mkdirSync(path.dirname(privPath), { recursive: true, mode: 0o700 })
fs.mkdirSync(path.dirname(pubPath), { recursive: true })
const { publicKey, privateKey } = generateManifestKeyPair()
fs.writeFileSync(privPath, privateKey, { encoding: 'utf8', mode: 0o600 })
fs.chmodSync(privPath, 0o600)
fs.writeFileSync(pubPath, publicKey, { encoding: 'utf8', mode: 0o644 })
fs.chmodSync(pubPath, 0o644)

verifyPair(privPath, pubPath)
console.log('[keygen-desktop-manifest] 已生成免费 Ed25519 离线签名密钥对（私钥已按 0600 落盘，不在终端回显）：')
console.log(`  私钥（仅存本地 / GitHub Secret RELEASE_MANIFEST_ED25519_PRIVATE_KEY）: ${privPath}`)
console.log(`  公钥（配置 GitHub Variable FLOWCUBE_UPDATE_MANIFEST_PUBLIC_KEY 或复制至 desktop/build/update-manifest-pubkey.pem）: ${pubPath}`)
