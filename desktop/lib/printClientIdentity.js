const fs = require('fs')
const path = require('path')
const crypto = require('crypto')

function createPrintClientIdentity({ userDataPath, safeStorage, hostname, requireHttps = false }) {
  const identityFile = path.join(userDataPath, 'print-client-id.json')
  let clientId
  try {
    const stored = JSON.parse(fs.readFileSync(identityFile, 'utf8'))?.clientId
    if (/^desktop:[a-f0-9-]{36}$/.test(stored)) clientId = stored
  } catch (error) {
    // 首次运行或损坏的 JSON 才能重新生成身份。文件被占用时保留原绑定。
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw new Error('暂时无法读取本机打印信息')
  }
  const credentials = new Map()
  const keyFor = origin => {
    const url = new URL(origin)
    const allowedProtocols = requireHttps ? ['https:'] : ['https:', 'http:']
    if (!allowedProtocols.includes(url.protocol) || url.username || url.password) {
      throw new Error(requireHttps ? '正式安装包仅允许通过 HTTPS 存取打印工作站凭据' : '打印服务器地址无效')
    }
    return url.origin
  }
  function reset() {
    clientId = `desktop:${crypto.randomUUID()}`
    fs.mkdirSync(userDataPath, { recursive: true })
    fs.writeFileSync(identityFile, JSON.stringify({ clientId }), { mode: 0o600 })
    credentials.clear()
    return getInfo()
  }
  if (!clientId) reset()
  const credentialFile = origin => path.join(userDataPath, `print-client-${crypto.createHash('sha256').update(keyFor(origin)).digest('hex')}.enc`)
  const canPersist = () => safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text'
  function getInfo() { return { clientId, hostname: String(hostname || '').slice(0, 200) } }
  function getCredential(origin) {
    const key = keyFor(origin)
    if (credentials.has(key)) return credentials.get(key)
    let encrypted
    try {
      encrypted = fs.readFileSync(credentialFile(origin))
    } catch (error) {
      if (error.code === 'ENOENT') return null
      throw new Error('暂时无法读取本机打印信息')
    }
    if (!canPersist()) throw new Error('暂时无法读取本机打印信息')
    try {
      const stored = JSON.parse(safeStorage.decryptString(encrypted))
      if (stored.clientId !== clientId) return null
      if (!/^[a-f0-9]{64}$/.test(stored.credential)) return { unreadable: true }
      credentials.set(key, stored.credential)
      return stored.credential
    } catch {
      // 已有密文无法解密时允许管理员主动恢复，禁止后台自行更换电脑身份。
      return { unreadable: true }
    }
  }
  function setCredential(origin, credential) {
    if (!/^[a-f0-9]{64}$/.test(credential || '')) throw new Error('打印工作站凭据格式无效')
    const key = keyFor(origin)
    credentials.set(key, credential)
    const persisted = canPersist()
    if (persisted) {
      fs.writeFileSync(credentialFile(origin), safeStorage.encryptString(JSON.stringify({ clientId, credential })), { mode: 0o600 })
      fs.chmodSync(credentialFile(origin), 0o600)
    }
    return { persisted }
  }
  return { getInfo, getCredential, setCredential, reset }
}
module.exports = { createPrintClientIdentity }
