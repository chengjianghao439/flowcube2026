'use strict'

// 仅由 release-prod.sh 在三端验收及可选中转都完成后调用。清理结果独立记账。
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const { assessLiveRelease, resolveManifestPublicKey } = require('./verify-live-release.cjs')

function protectedReleases(releases, tag, sha, remoteRefs) {
  const versions = releases.filter(r => r.draft === false && r.prerelease === false && /^v\d+\.\d+\.\d+$/.test(r.tag_name))
  if (versions.some(r => !Number.isFinite(Date.parse(r.published_at)))) throw Error('正式版发布时间不明')
  versions.sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))
  const [current, previous, third] = versions
  if (!previous || current.tag_name !== tag || current.target_commitish !== sha ||
      Date.parse(current.published_at) === Date.parse(previous.published_at) ||
      Date.parse(previous.published_at) === Date.parse(third?.published_at) ||
      current.tag_name === previous.tag_name || previous.target_commitish === sha) throw Error('正式版顺序不明')
  const refs = new Map(remoteRefs.trim().split('\n').map(line => line.split('\t').reverse()))
  if (refs.get('refs/heads/main') !== sha) throw Error('main 已变更')
  for (const release of [current, previous]) {
    const ref = 'refs/tags/' + release.tag_name
    const commit = release.target_commitish
    const markers = release.body?.match(/<!-- flowcube-windows .*? -->/g) || []
    if (!/^[a-f0-9]{40}$/.test(commit) || (refs.get(ref + '^{}') || refs.get(ref)) !== commit ||
        markers.length !== 1 || !new RegExp('^<!-- flowcube-windows ' + commit + ' [0-9a-f]{64} -->$').test(markers[0])) throw Error('正式版标签与发布凭据不一致')
  }
  return { current: sha, previous: previous.target_commitish }
}

async function publicHealth(origin) {
  const [latestJson, appUpdate, pdaVersion, health] = await Promise.all(
    ['/latest.json', '/api/app-update/latest', '/api/pda/version', '/api/health'].map(async api => {
      const response = await fetch(new URL(api, origin), {
        headers: { 'Cache-Control': 'no-cache' }, redirect: 'error', signal: AbortSignal.timeout(15000),
      })
      if (!response.ok) throw Error('公网接口失败')
      return response.json()
    }))
  const pda = require('../backend/apk/version.json')
  const expected = {
    origin, desktopVersion: require('../desktop/package.json').version, pdaVersion: pda.version,
    pdaVersionCode: pda.versionCode, manifestPublicKey: resolveManifestPublicKey(),
  }
  if (!expected.manifestPublicKey || !assessLiveRelease({ latestJson, appUpdate, pdaVersion, health }, expected).every(x => x.ok)) {
    throw Error('公网版本或健康异常')
  }
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    timeout: 45000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options,
  }).trim()
}

function onServer(pair, repo, fd) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'fc-retention-'))
  const config = key => run('node', ['scripts/read-deploy-config.js', 'server.' + key])
  const socket = path.join(temp, 'mux')
  const options = ['-o', 'ControlMaster=auto', '-o', 'ControlPath=' + socket, '-o', 'ControlPersist=60',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', '-o', 'ForwardAgent=no']
  try {
    const host = config('host'), port = config('sshPort')
    const known = run('gh', ['variable', 'get', 'FLOWCUBE_SSH_KNOWN_HOSTS', '--repo', repo])
    run('bash', ['scripts/setup-ci-ssh-trust.sh', temp], {
      env: { ...process.env, FLOWCUBE_SSH_HOST: host, FLOWCUBE_SSH_PORT: port, FLOWCUBE_SSH_KNOWN_HOSTS: known },
    })
    options.push('-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UserKnownHostsFile=' + path.join(temp, 'flowcube_known_hosts'),
      '-o', 'HostKeyAlias=' + (Number(port) === 22 ? host : '[' + host + ']:' + port))
    const source = fs.readFileSync(path.join(__dirname, 'release_image_retention.py'), 'utf8')
    const input = source + '\nmain(' + JSON.stringify({ ...pair, root: config('appPath') }) + ')\n'
    // 服务器仅接收脚本及已核实的发布身份。逐行落盘，断线时保留最后一个已知阶段。
    const child = spawnSync('ssh', [...options, 'flowcube-prod', 'timeout 900 python3 -u -'], {
      input, timeout: 930000, stdio: ['pipe', fd, 'pipe'],
    })
    if (child.status !== 0) throw Error('远程清理未完成')
  } finally {
    if (fs.existsSync(socket)) spawnSync('ssh', [...options, '-O', 'exit', 'flowcube-prod'], { timeout: 5000, stdio: 'ignore' })
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

async function afterRelease(env = process.env) {
  const { GITHUB_SHA: sha, RELEASE_TAG: tag, GITHUB_REPOSITORY: repo, FLOWCUBE_ERP_ORIGIN: origin } = env
  if (!/^[0-9a-f]{40}$/.test(sha) || env.FLOWCUBE_VERIFIED_SHA !== sha || tag !== 'v' + require('../desktop/package.json').version) {
    throw Error('缺少本次发布验收')
  }
  const dir = path.join('output', 'release-' + tag)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = path.join(dir, 'image-retention-' + Date.now() + '.jsonl')
  const fd = fs.openSync(file, 'wx', 0o600)
  const record = event => fs.writeSync(fd, JSON.stringify(event) + '\n')
  console.log('==> 镜像清理记录 ' + file)
  let phase = '核对正式版本'
  try {
    const pages = JSON.parse(run('gh', ['api', '--paginate', '--slurp', 'repos/' + repo + '/releases?per_page=100']))
    const refs = run('git', ['ls-remote', 'origin', 'refs/heads/main', 'refs/tags/v*'])
    const pair = protectedReleases(pages.flat(), tag, sha, refs)
    record({ event: 'releases', ...pair })
    phase = '清理前公网验收'
    await publicHealth(origin)
    phase = '生产镜像盘点与清理'
    try {
      onServer(pair, repo, fd)
    } finally {
      try {
        await publicHealth(origin)
        record({ event: 'public-health', ok: true })
      } catch {
        phase = '清理后公网复核'
        throw Error(phase)
      }
    }
    const events = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
    const summary = events.findLast(event => event.event === 'complete')
    if (!summary) throw Error('未收到清理完成记录')
    console.log('==> 镜像清理完成，删除 %d 个，保留 %d 个，可用空间变化 %d 字节', summary.deleted, summary.kept, summary.delta)
  } catch {
    record({ event: 'incomplete', phase })
    console.error('!! 镜像收尾中止于' + phase + '，记录见 ' + file)
    throw Error(phase)
  } finally {
    fs.closeSync(fd)
  }
}

module.exports = { protectedReleases, afterRelease }
if (require.main === module) {
  afterRelease().catch(() => { process.exitCode = 1 })
}
