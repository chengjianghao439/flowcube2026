#!/usr/bin/env node
'use strict'

/**
 * 发版后线上核对脚本回归（离线，假 fetch）。
 *
 * 重点是 PDA：2026-09-18 发 v0.9.20 时才发现 v0.9.19 的 PDA 发布从未成功（failed + cancelled），
 * 生产 /api/pda/version 一直停在 0.9.18/126，而其它链路全绿。这里固定住「PDA 落后必须判失败
 * 并给出补跑命令」的行为。
 */

const assert = require('node:assert')
const { test } = require('node:test')
const { createHash } = require('node:crypto')
const { generateManifestKeyPair, signManifestPayload } = require('../desktop/lib/manifestSignature')

const { assessLiveRelease, resolveOrigin, verifyLiveRelease } = require('../scripts/verify-live-release.cjs')

const EXPECTED = { desktopVersion: '0.9.20', pdaVersion: '0.9.20', pdaVersionCode: 128 }

const goodPayloads = {
  latestJson: {
    version: '0.9.20',
    url: '/versions/v0.9.20/FlowCube-Setup-0.9.20.exe',
    sha256: 'f'.repeat(64),
    notes: '# v0.9.20\n\n说明',
  },
  appUpdate: { success: true, data: { version: '0.9.20' } },
  pdaVersion: { success: true, data: { version: '0.9.20', versionCode: 128, available: true, downloadUrl: 'https://x/api/pda/download?v=0.9.20&code=128', releaseNote: '本版修复…' } },
  health: { success: true, data: { status: 'ok' } },
}

test('全部一致时通过', () => {
  const checks = assessLiveRelease(goodPayloads, EXPECTED)
  assert.equal(checks.filter(c => !c.ok).length, 0, JSON.stringify(checks.filter(c => !c.ok)))
})

test('PDA 落后一个版本（v0.9.19 的真实故障）必须判失败', () => {
  const checks = assessLiveRelease({
    ...goodPayloads,
    pdaVersion: { success: true, data: { version: '0.9.18', versionCode: 126, available: true, downloadUrl: 'https://x/api/pda/download?code=126', releaseNote: '旧说明' } },
  }, EXPECTED)
  const failed = checks.filter(c => !c.ok).map(c => c.name)
  assert.deepEqual(failed, ['PDA 已发布版本', 'PDA 已发布 versionCode', 'PDA 安装包可下载'])
})

test('桌面清单/接口版本不一致时判失败', () => {
  const checks = assessLiveRelease({
    ...goodPayloads,
    latestJson: { ...goodPayloads.latestJson, version: '0.9.19', url: '/versions/v0.9.19/FlowCube-Setup-0.9.19.exe', notes: '# v0.9.19' },
    appUpdate: { success: true, data: { version: '0.9.19' } },
  }, EXPECTED)
  const failed = checks.filter(c => !c.ok).map(c => c.name)
  assert.ok(failed.includes('桌面更新清单版本'))
  assert.ok(failed.includes('桌面安装包路径'))
  assert.ok(failed.includes('桌面更新接口版本'))
  assert.ok(!failed.some(name => name.startsWith('PDA')), '桌面问题不应误报 PDA')
})

test('缺少摘要或 notes 判失败', () => {
  const checks = assessLiveRelease({
    ...goodPayloads,
    latestJson: { version: '0.9.20', url: '/versions/v0.9.20/FlowCube-Setup-0.9.20.exe', sha256: '', notes: '' },
  }, EXPECTED)
  const failed = checks.filter(c => !c.ok).map(c => c.name)
  assert.deepEqual(failed, ['桌面安装包摘要', '桌面更新说明'])
})

test('PDA 落后时打印补跑命令，且整体退出为失败', async () => {
  const lines = []
  const result = await verifyLiveRelease({
    origin: 'https://example.test',
    expected: EXPECTED,
    logger: line => lines.push(line),
    fetchImpl: async url => {
      const payload = String(url).includes('pda/version')
        ? { success: true, data: { version: '0.9.18', versionCode: 126, available: true, downloadUrl: '/api/pda/download?code=126', releaseNote: '旧' } }
        : String(url).includes('app-update')
          ? goodPayloads.appUpdate
          : String(url).includes('latest.json')
            ? goodPayloads.latestJson
            : goodPayloads.health
      return { ok: true, status: 200, json: async () => payload }
    },
  })
  assert.equal(result.ok, false)
  const output = lines.join('\n')
  assert.match(output, /gh workflow run build-pda-apk\.yml --ref main -f checkout_ref=/)
  assert.match(output, /❌ PDA 已发布版本/)
})

test('origin 解析：--origin、环境变量、deploy 配置依次生效', () => {
  assert.equal(resolveOrigin(['--origin', 'https://a.test/'], {}, () => 'https://ignored'), 'https://a.test')
  assert.equal(resolveOrigin([], { FLOWCUBE_ERP_ORIGIN: 'https://b.test' }, () => 'https://ignored'), 'https://b.test')
  assert.equal(resolveOrigin([], {}, () => 'https://c.test\n'), 'https://c.test')
  assert.throws(() => resolveOrigin([], {}, () => { throw new Error('missing') }), /缺少站点的 origin/)
})

for (const scenario of ['ok', 'corrupt', 'unavailable', 'missing-hash']) {
  test(`线上验收必须实际读取桌面和 PDA 包并核对 SHA256：${scenario}`, async () => {
    const binary = Buffer.from('fixture-installation-package')
    const hash = createHash('sha256').update(binary).digest('hex')
    const downloads = []
    const result = await verifyLiveRelease({ origin: 'https://fixture.test', expected: EXPECTED, logger: () => {},
      fetchImpl: async url => {
        if (url.endsWith('/latest.json')) return { ok: true, json: async () => ({ ...goodPayloads.latestJson, sha256: hash }) }
        if (url.endsWith('/api/app-update/latest')) return { ok: true, json: async () => ({
          success: true, data: { ...goodPayloads.latestJson, sha256: hash },
        }) }
        if (url.endsWith('/api/pda/version')) return { ok: true, json: async () => ({ success: true, data: { ...goodPayloads.pdaVersion.data,
          downloadUrl: '/api/pda/download?code=128', sha256: scenario === 'missing-hash' ? '' : hash } }) }
        if (url.endsWith('/api/health')) return { ok: true, json: async () => goodPayloads.health }
        downloads.push(url)
        return new Response(scenario === 'corrupt' ? 'wrong bytes' : binary, { status: scenario === 'unavailable' ? 404 : 200 })
      },
    })
    assert.equal(result.ok, scenario === 'ok')
    if (scenario === 'ok') assert.equal(downloads.length, 2, '不能只检查 manifest 的摘要格式')
    else assert.ok(result.checks.some(c => !c.ok && /下载完整性/.test(c.name)))
    if (scenario === 'missing-hash') assert.deepEqual(downloads, [])
  })
}

test('启用 Ed25519 公钥时核验 latest.json 与 /api/app-update/latest 签名，缺签或篡改判失败', () => {
  const { publicKey, privateKey } = generateManifestKeyPair()
  const info = {
    version: '0.9.20',
    sha256: 'f'.repeat(64),
    filename: 'FlowCube-Setup-0.9.20.exe',
  }
  const signed = signManifestPayload(info, privateKey)
  const signedPayloads = {
    ...goodPayloads,
    latestJson: { ...goodPayloads.latestJson, ...signed },
    appUpdate: { success: true, data: { ...info, ...signed } },
  }
  const okChecks = assessLiveRelease(signedPayloads, { ...EXPECTED, manifestPublicKey: publicKey })
  assert.equal(okChecks.filter(c => !c.ok).length, 0, JSON.stringify(okChecks.filter(c => !c.ok)))
  assert.ok(okChecks.some(c => c.name === '桌面更新清单 Ed25519 签名' && c.ok))

  const missingSig = assessLiveRelease(goodPayloads, { ...EXPECTED, manifestPublicKey: publicKey })
  assert.ok(missingSig.some(c => c.name === '桌面更新清单 Ed25519 签名' && !c.ok))

  const tampered = assessLiveRelease({
    ...signedPayloads,
    appUpdate: { success: true, data: { ...info, ...signed, sha256: 'e'.repeat(64) } },
  }, { ...EXPECTED, manifestPublicKey: publicKey })
  assert.ok(tampered.some(c => c.name === '桌面更新清单 Ed25519 签名' && !c.ok))
})

// 与 release-desktop.js、app-update.service.js、pda.apk.service.js 对齐。签名密钥只在进程内生成。
const site = 'https://release.example.test'
const expected = { desktopVersion: '0.18.0', pdaVersion: '0.18.0', pdaVersionCode: 179 }
const filename = 'FlowCube-Setup-0.18.0.exe'
const exePath = '/versions/v0.18.0/' + filename
const exe = Buffer.from('test Windows installer')
const apk = Buffer.from('test Android installer')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const apkPath = '/api/pda/download?v=0.18.0&code=179&sha256=' + hash(apk) + '&t=1800000000000'
const signingKey = generateManifestKeyPair()
const sign = manifest => signManifestPayload({ filename, ...manifest }, signingKey.privateKey)

function releaseFixture() {
  const latest = {
    version: expected.desktopVersion, url: exePath, sha256: hash(exe), sourceSha: 'a'.repeat(40),
    notes: '# v0.18.0', publishedAt: '2026-12-10T06:00:00Z',
  }
  Object.assign(latest, sign(latest))
  const desktop = {
    version: latest.version, url: site + exePath, filename, sha256: latest.sha256, notes: latest.notes,
    publishedAt: latest.publishedAt, signature: latest.signature, signatureAlg: latest.signatureAlg,
  }
  const pda = {
    version: expected.pdaVersion, versionCode: expected.pdaVersionCode, available: true, size: apk.length,
    downloadUrl: site + apkPath, sha256: hash(apk), publishedAt: latest.publishedAt, releaseNote: '本版说明',
  }
  return {
    latest, app: { success: true, message: 'ok', data: desktop }, pda: { success: true, data: pda },
    key: signingKey.publicKey, downloads: [], requests: [], logs: [],
  }
}

async function verifyFixture(fixture) {
  const responses = new Map([
    ['/latest.json', fixture.latest], ['/api/app-update/latest', fixture.app],
    ['/api/pda/version', fixture.pda], ['/api/health', goodPayloads.health],
  ])
  return verifyLiveRelease({
    origin: site, expected, manifestPublicKey: fixture.key, logger: line => fixture.logs.push(line),
    fetchImpl: async (url, options) => {
      const endpoint = new URL(url).pathname
      fixture.requests.push({ url, redirect: options.redirect })
      if (!responses.has(endpoint)) fixture.downloads.push(url)
      const response = responses.has(endpoint)
        ? Response.json(responses.get(endpoint))
        : new Response(endpoint === '/api/pda/download' ? apk : exe)
      if (endpoint === fixture.redirect) Object.defineProperty(response, 'redirected', { value: true })
      return response
    },
  })
}

for (const kind of ['正式绝对地址', '相对地址与时间戳', '旧版仅 code', '更新接口直接返回清单']) {
  test('同站 HTTPS 清单与两端摘要通过，逐包下载且不跟随跳转 ' + kind, async () => {
    const f = releaseFixture()
    if (kind === '相对地址与时间戳') {
      f.latest.url = site + exePath
      f.app.data.url = exePath
      f.pda.data.downloadUrl = apkPath
    }
    if (kind === '旧版仅 code') {
      delete f.app.data.filename
      f.app.data.fileName = filename
      f.pda.data.downloadUrl = '/api/pda/download?code=179'
    }
    if (kind === '更新接口直接返回清单') {
      f.app = { ...f.latest, url: exePath.slice(1) }
      f.pda.data.downloadUrl = apkPath.slice(1)
    }
    const result = await verifyFixture(f)
    assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok)))
    assert.deepEqual(f.downloads, [site + exePath, new URL(f.pda.data.downloadUrl, site).href])
    assert.equal(f.requests.length, 6)
    assert.ok(f.requests.every(call => call.redirect === 'error'))
  })
}

const badDesktop = [
  ['更新接口 HTTP', f => { f.app.data.url = 'http://release.example.test' + exePath }],
  ['更新接口异域', f => { f.app.data.url = 'https://other.test' + exePath }],
  ['更新接口不同端口', f => { f.app.data.url = site + ':9443' + exePath }],
  ['协议相对异域', f => { f.app.data.url = '//other.test' + exePath }],
  ['下载地址带用户信息', f => { f.app.data.url = 'https://user@release.example.test' + exePath }],
  ['更新接口路径错前缀', f => { f.app.data.url = '/other' + exePath }],
  ['更新接口路径文件名错误', f => { f.app.data.url = '/versions/v0.18.0/Other.exe' }],
  ['更新接口缺地址', f => { delete f.app.data.url }],
  ['公开清单路径错前缀', f => { f.latest.url = '/other' + exePath }],
  ['公开清单异域', f => { f.latest.url = 'https://other.test' + exePath }],
  ['公开清单版本目录错误', f => { f.latest.url = '/versions/v0.17.0/' + filename }],
  ['更新接口文件名另签', f => {
    f.app.data.filename = 'Other.exe'
    Object.assign(f.app.data, sign(f.app.data))
  }],
  ['公开清单 fileName 错误', f => { f.latest.fileName = 'Other.exe' }],
  ['摘要另签但与公开清单不同', f => {
    f.app.data.sha256 = hash(apk)
    Object.assign(f.app.data, sign(f.app.data))
  }],
  ['接口缺摘要', f => { delete f.app.data.sha256 }],
  ['不匹配的公钥', f => { f.key = generateManifestKeyPair().publicKey }],
  ['无效的公钥文本', f => { f.key = 'not-a-public-key' }],
  ['更新接口签名错误', f => { f.app.data.signature = 'broken' }],
  ['公开清单缺签名', f => { delete f.latest.signature }],
  ['更新接口报告失败', f => { f.app.success = false }],
  ['更新接口无效成功标记', f => { f.app.success = 'false' }],
  ['公开清单报告失败', f => { f.latest.success = false }],
]
const badPda = [
  ['版本接口报告失败', f => { f.pda.success = false }],
  ['版本接口缺成功标记', f => { delete f.pda.success }],
  ['清单 versionCode 类型错误', f => { f.pda.data.versionCode = [179] }],
  ['版本号仅为前缀', f => { f.pda.data.downloadUrl = '/api/pda/download?code=1790' }],
  ['相近参数名', f => { f.pda.data.downloadUrl = '/api/pda/download?othercode=179' }],
  ['重复 code', f => { f.pda.data.downloadUrl += '&code=179' }],
  ['错误下载接口', f => { f.pda.data.downloadUrl = '/other' + apkPath }],
  ['版本冲突', f => { f.pda.data.downloadUrl = '/api/pda/download?code=179&v=0.17.0' }],
  ['摘要冲突', f => { f.pda.data.downloadUrl = '/api/pda/download?code=179&sha256=' + hash(exe) }],
  ['重复版本', f => { f.pda.data.downloadUrl += '&v=0.17.0' }],
  ['重复摘要', f => { f.pda.data.downloadUrl += '&sha256=' + hash(exe) }],
  ['缺包摘要', f => { delete f.pda.data.sha256 }],
  ['异域', f => { f.pda.data.downloadUrl = 'https://other.test' + apkPath }],
  ['HTTP', f => { f.pda.data.downloadUrl = 'http://release.example.test' + apkPath }],
  ['不同端口', f => { f.pda.data.downloadUrl = site + ':9443' + apkPath }],
]
for (const [platform, cases] of [['桌面', badDesktop], ['PDA', badPda]]) {
  for (const [description, change] of cases) {
    test(platform + '清单拒绝' + description + '，两端均不下载', async () => {
      const f = releaseFixture()
      change(f)
      const result = await verifyFixture(f)
      assert.equal(result.ok, false)
      assert.ok(result.checks.some(c => !c.ok && c.name.startsWith(platform)))
      assert.deepEqual(f.downloads, [])
      assert.doesNotMatch(f.logs.join('\n'), /gh workflow run/)
    })
  }
}

for (const endpoint of ['/latest.json', '/api/app-update/latest', '/api/pda/version', '/api/health']) {
  test('清单响应已跳转则停止验收且不下载 ' + endpoint, async () => {
    const f = releaseFixture()
    f.redirect = endpoint
    await assert.rejects(verifyFixture(f), /跳转/)
    assert.deepEqual(f.downloads, [])
  })
}

for (const endpoint of [exePath, '/api/pda/download']) {
  test('安装包即使字节正确也拒绝跳转 ' + endpoint, async () => {
    const f = releaseFixture()
    f.redirect = endpoint
    const result = await verifyFixture(f)
    assert.equal(result.ok, false)
    assert.ok(result.checks.some(c => !c.ok && /跳转/.test(c.detail)))
    assert.doesNotMatch(f.logs.join('\n'), /gh workflow run/)
  })
}

for (const [version, code, suggestRetry] of [
  ['0.9.20', 128, true], ['0.18.1', 180, false], ['0.18.1', 178, false], ['0.17.0', 180, false],
]) {
  test(`仅在 PDA 确实落后时提示补跑 ${version} / ${code}`, async () => {
    const f = releaseFixture()
    Object.assign(f.pda.data, {
      version, versionCode: code, downloadUrl: `/api/pda/download?v=${version}&code=${code}&sha256=${hash(apk)}`,
    })
    const result = await verifyFixture(f)
    assert.equal(result.ok, false)
    assert.deepEqual(f.downloads, [])
    assert.equal(f.logs.some(line => line.includes('gh workflow run')), suggestRetry)
  })
}

for (const [description, downloadUrl, suggestRetry] of [
  ['合法本站地址', site + '/api/pda/download?v=0.17.0&code=178&t=1800000000000', true],
  ['缺地址', undefined, false],
  ['外站', 'https://other.test/api/pda/download?code=178', false],
  ['HTTP', 'http://release.example.test/api/pda/download?code=178', false],
  ['路径错误', '/other/api/pda/download?code=178', false],
  ['错用目标序号', '/api/pda/download?code=179', false],
  ['重复序号', '/api/pda/download?code=178&code=178', false],
  ['版本冲突', '/api/pda/download?code=178&v=0.18.0', false],
]) {
  test('缺摘要的旧版 PDA 仅对合法旧包地址提示补跑 ' + description, async () => {
    const f = releaseFixture()
    Object.assign(f.pda.data, { version: '0.17.0', versionCode: 178, downloadUrl })
    delete f.pda.data.sha256
    const result = await verifyFixture(f)
    assert.equal(result.ok, false)
    assert.deepEqual(f.downloads, [])
    assert.equal(f.logs.some(line => line.includes('gh workflow run')), suggestRetry)
  })
}
