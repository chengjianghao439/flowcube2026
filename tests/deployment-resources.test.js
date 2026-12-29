'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { gunzipSync } = require('node:zlib')
const { onEveryPr, propagatesFailure, reachableWorkflowCommands, workflowScriptReachability } = require('./helpers/workflowScriptReachability')
const root = path.resolve(__dirname, '..')

// A37：新增备份窗口必须增加总预算，不能挤掉旧加载/迁移/回退等待。
// 反向验证：外层恢复 2400、删除 create/verify 任一命令或缩短 job/PDA 等待都应失败。
test('A37 备份与回执共用有界窗口，部署与PDA预算覆盖新增时间', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const step = wf.jobs.deploy.steps.find(s => s.name === 'Deploy backend and frontend on server')
  const update = fs.readFileSync(path.join(root, 'scripts/server-update.sh'), 'utf8')
  const backup = update.match(/bounded (\d+) bash -c '([^']+)'/)
  assert.ok(backup && backup[2].includes('create') && backup[2].includes('verify'), '本次创建及独立回执复核必须合用有界预算')
  assert.equal(Number(backup[1]), 300)
  const outer = Number(step.run.match(/timeout -k 600 (\d+) bash scripts\/server-update.sh/)[1])
  assert.ok(outer >= 2400 + Number(backup[1]), '新增备份窗口不能占用原有部署预算')
  const wait = fs.readFileSync(path.join(root, 'scripts/wait-release-checks.js'), 'utf8')
  const waitMinutes = Number(wait.match(/includes\('deploy-browser.yml'\) \? (\d+) :/)[1])
  assert.ok(waitMinutes > wf.jobs.deploy['timeout-minutes'], 'PDA 脚本等待必须长于浏览器 job')
})

// 2026-09-19：本机为盘点做了 30+ 次独立短 SSH 连接、多次被本地 timeout 强杀，把自己的出口 IP
// 打到服务器 sshd 限流（banner 阶段超时），而同一时刻 CI 出口 IP 完全正常——诊断能力不该绑在
// 单一来源 IP 上，因此新增 `workflow_dispatch` 的只读诊断 workflow（`.github/workflows/server-diagnostics.yml`）。
// **只读是它存在的前提**：一旦有人往里加删除/重启/清理命令，它就变成一个没有回滚预案的生产写入口。
// 反向验证：往远程脚本里加任一写操作命令、或删掉任一必需采集项，本断言都必须失败。
// 反向验证：任一工作流改回网络采信或移除可信材料变量都会失败。
test('SSH host identity comes only from pinned known_hosts', () => {
  const action = fs.readFileSync(path.join(root, '.github/actions/release-ssh/action.yml'), 'utf8')
  const trust = fs.readFileSync(path.join(root, 'scripts/setup-ci-ssh-trust.sh'), 'utf8')
    .replace(/^\s*#.*$/gm, '')
  assert.match(action, /bash "\$scripts_dir\/setup-ci-ssh-trust\.sh"/)
  assert.doesNotMatch(action + trust, /ssh-keyscan/)
  for (const f of ['deploy-browser.yml', 'server-diagnostics.yml', 'build-desktop.yml', 'build-pda-apk.yml', 'probe-release-ssh.yml']) {
    const src = fs.readFileSync(path.join(root, '.github/workflows', f), 'utf8').replace(/^\s*#.*$/gm, '')
    assert.match(src, /uses: \.\/\.github\/actions\/release-ssh/)
    assert.match(src, /FLOWCUBE_SSH_KNOWN_HOSTS/)
    assert.doesNotMatch(src, /ssh-keyscan/)
  }
})

// 2026-10-08：预检创建的 master 未配置保活；接收端已验完中转包，runner 仍等满
// 1100s，随后复用同一连接的兜底命令再超时。只给后续 slave 加 -o 不改变 master。
// 离线使用真实 OpenSSH 解析生成配置；删除任一保活项必须使本守卫失败。
test('浏览器部署首次建立的 SSH master 必须具有有界保活', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-ssh-master-'))
  const file = path.join(dir, 'config')
  function verify(source) {
    fs.writeFileSync(file, source)
    const r = spawnSync('ssh', ['-G', '-F', file, 'fixture.invalid'], { encoding: 'utf8', timeout: 5000 })
    assert.equal(r.status, 0, r.stderr)
    const values = Object.fromEntries(r.stdout.trim().split('\n').map(l => {
      const i = l.indexOf(' '); return [l.slice(0, i), l.slice(i + 1)]
    }))
    assert.equal(values.controlmaster, 'auto')
    assert.equal(values.controlpersist, '300')
    assert.equal(values.serveraliveinterval, '30', '首连接不能沿用默认 0 秒保活')
    assert.equal(values.serveralivecountmax, '10', '失效连接必须有界退出')
  }
  try {
    const keyPath = path.join(dir, 'host')
    const key = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', keyPath], { encoding: 'utf8' })
    assert.equal(key.status, 0, key.stderr)
    const trust = spawnSync('bash', ['scripts/setup-ci-ssh-trust.sh', dir], {
      cwd: root,
      env: {
        ...process.env,
        FLOWCUBE_SSH_HOST: 'fixture.invalid',
        FLOWCUBE_SSH_PORT: '22',
        FLOWCUBE_SSH_KNOWN_HOSTS: 'fixture.invalid ' + fs.readFileSync(keyPath + '.pub', 'utf8'),
        FLOWCUBE_WG_SERVER_IP: '10.203.85.1',
      },
      encoding: 'utf8',
    })
    assert.equal(trust.status, 0, trust.stderr)
    const config = fs.readFileSync(file, 'utf8')
    verify(config)
    for (const key of ['ServerAliveInterval', 'ServerAliveCountMax']) {
      assert.throws(() => verify(config.replace(new RegExp('^\\s*' + key + '.*$', 'gm'), '')),
        { code: 'ERR_ASSERTION' }, `删除 ${key} 必须使守卫失败`)
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('磁盘预检的首个 SSH 调用必须携带保活选项', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const run = wf.jobs.deploy.steps.find(s => s.name === 'Deploy backend and frontend on server').run
  const common = run.match(/^SSH_COMMON=\([^\n]+\)$/m)
  const disk = run.match(/DISK_USAGE="\$\(([\s\S]*?)\)"\s*\\\n\s*\|\|/)
  assert.ok(common && disk, '缺少原始首连接预检脚本')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-ssh-preflight-'))
  const log = path.join(dir, 'arguments')
  const script = `set -euo pipefail
timeout() { shift 3; "$@"; }
ssh() { printf '%s\\n' "$@" > "$PROBE_ARGUMENTS"; printf '/ 19000MB\\n'; }
${common[0]}
DISK_USAGE=$(${disk[1].replace(/\$\{\{[^}]+\}\}/g, 'fixture')})
`
  try {
    const r = spawnSync('bash', ['-c', script], { encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PROBE_ARGUMENTS: log } })
    assert.equal(r.status, 0, r.stderr)
    const args = fs.readFileSync(log, 'utf8').trim().split('\n')
    assert.ok(args.includes('ServerAliveInterval=30'), '预检创建 master 时必须就有保活')
    assert.ok(args.includes('ServerAliveCountMax=10'), '首连接也必须有失效上限')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('HTTPS 接收失败后只释放本 workflow 的 master，再进入兜底传输', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const wf = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const run = wf.jobs.deploy.steps.find(s => s.name === 'Deploy backend and frontend on server').run
  function verify(source) {
    const fallback = source.match(/if \[ "\$HTTPS_OK" != 1 \]; then([\s\S]*?)UPLOAD_STREAMS=/)
    assert.ok(fallback, '接收失败须进入原有界兜底路径')
    assert.match(fallback[1], /timeout -k 5 10 ssh "\$\{SSH_COMMON\[@\]\}" -p "\$SSH_PORT" -O exit "\$SSH_TARGET"[^\n]*\|\| true/,
      '兜底不能复用刚才已失效的 master，也不能关闭其他目标的连接')
  }
  verify(run)
  assert.throws(() => verify(run.replace('-O exit', '-O check')), { code: 'ERR_ASSERTION' })
})

test('服务器只读诊断 workflow 必须保持只读，且真的在采集现场信息', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const file = path.join(root, '.github/workflows/server-diagnostics.yml')
  assert.ok(fs.existsSync(file), '只读诊断 workflow 缺失（本机 IP 被限流时的唯一诊断通道）')
  const wf = yaml.load(fs.readFileSync(file, 'utf8'))
  const steps = Object.values(wf.jobs).flatMap(j => j.steps || [])
  const run = steps.map(s => s.run || '').join('\n')
  // 必须真的采集这些现场信息，否则脚本被清空后守卫会「静默通过」
  for (const needle of ['free -m', 'df -h', 'docker ps', 'docker stats', 'oom', 'du -sh']) {
    assert.ok(run.includes(needle), `诊断脚本必须包含 ${needle}`)
  }
  // 不得含写操作：按命令形态匹配（而非关键词），避免匹配到注释里的中文说明
  const forbidden = [
    /\brm\s+-/, /\brmi\b/, /\bmv\s+/, /\btruncate\b/, /\bdd\s+if=/,
    /docker\s+(prune|system\s+prune|volume\s+rm|container\s+rm|stop|restart|kill)\b/,
    /docker\s+compose\s+(up|down|stop|restart|rm)\b/,
    /journalctl\s+--vacuum/, /\bsystemctl\s+(start|stop|restart|disable|enable)\b/,
    /\bpkill\b/, /\bkillall\b/, /\bcrontab\b/,
  ]
  for (const re of forbidden) {
    assert.ok(!re.test(run), `只读诊断脚本出现写操作命令：${re}`)
  }
})

test('生产磁盘与镜像盘点脚本 scripts/prod-disk-audit.sh 严格只读且使用单连接复用', () => {
  const file = path.join(root, 'scripts/prod-disk-audit.sh')
  assert.ok(fs.existsSync(file), '缺少 scripts/prod-disk-audit.sh')
  const code = fs.readFileSync(file, 'utf8').split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
  assert.match(code, /ControlMaster=auto/)
  assert.match(code, /ServerAliveInterval=30/)
  assert.match(code, /docker images/)
  assert.match(code, /df -Pm/)
  assert.match(code, /vmstat/)
  for (const forbidden of [/\bdocker\s+rmi\b/, /\bdocker\s+system\s+prune\b/, /\bdocker\s+image\s+prune\b/, /\brm\s+-rf?\b/, /\bdocker\s+compose\s+(?:stop|down|up|restart)\b/]) {
    assert.doesNotMatch(code, forbidden, `只读盘点脚本不得包含写操作：${forbidden}`)
  }
})

test('Caddy 模板与维护页为上游 502/503 提供友好维护响应，且绝不伪装成正常页面或 200', () => {
  const caddy = fs.readFileSync(path.join(root, 'docker/Caddyfile'), 'utf8')
  const html = fs.readFileSync(path.join(root, 'docker/maintenance.html'), 'utf8')
  assert.match(caddy, /\(maintenance_fallback\)/)
  assert.equal((caddy.match(/import maintenance_fallback/g) || []).length, 2, '域名与 IP 两个站点均须启用维护页兜底')
  assert.match(caddy, /\{http\.error\.status_code\} in \[502, 503\]/)
  assert.match(caddy, /SERVICE_MAINTENANCE[^\n]*503/)
  assert.match(caddy, /@web not path \/api\/\* \/_ops\/\*/)
  assert.match(caddy, /rewrite \* \/maintenance\.html/)
  assert.doesNotMatch(html, /<title>极序 Flow<\/title>/, '维护页不得复用正常页精确标题，避免误导发布门禁')
  assert.match(html, /系统正在升级维护/)
})

test('Dockerfile.backend 在同一 RUN 层清理 npm 缓存与非运行态文件，并在构建期执行核心依赖自检', () => {
  const df = fs.readFileSync(path.join(root, 'Dockerfile.backend'), 'utf8')
  const npmRuns = df.match(/RUN npm ci[\s\S]*?(?=\n(?:COPY|ENV|RUN|EXPOSE|ENTRYPOINT|LABEL|$))/g) || []
  assert.equal(npmRuns.length, 2, '应覆盖 backend 与 browser-smoke 两处 npm ci')
  for (const block of npmRuns) {
    assert.match(block, /rm -rf [^\n]*\/root\/\.npm/, '每个 npm ci RUN 层必须同层清理 /root/.npm 缓存')
    assert.match(block, /-name '\*\.map'/, '必须清理非运行态 source map')
  }
  assert.match(df, /node scripts\/check-label-renderer\.cjs && node scripts\/check-runtime-deps\.cjs/)
  assert.ok(fs.existsSync(path.join(root, 'backend/scripts/check-runtime-deps.cjs')))
})

test('部署总超时穿透内层等待，停写清理必须在强杀前执行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-nested-timeout-'))
  const log = path.join(dir, 'events'), pids = path.join(dir, 'pids')
  fs.writeFileSync(path.join(dir, 'docker'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.PROBE_PIDS, JSON.stringify([process.pid,process.ppid]));setInterval(()=>{},1000);\n`, { mode: 0o755 })
  fs.writeFileSync(path.join(dir, 'gate.sh'), `set -euo pipefail\ntrap 'echo cleanup >> "$PROBE_LOG"' EXIT\ntrap 'exit 143' TERM\n. scripts/lib/runtime-guards.sh\nDOCKER_COMMAND_TIMEOUT=20 docker run\n`)
  fs.writeFileSync(path.join(dir, 'deploy.sh'), `set -Eeuo pipefail\ntrap 'echo stop_cleanup >> "$PROBE_LOG"; exit 1' TERM ERR\nbash "$PROBE_DIR/gate.sh"\n`)
  let failure, failed = false
  try {
    const r = spawnSync('bash', ['-c', 't=$(type -P timeout || type -P gtimeout); exec "$t" -k 2 1 bash "$PROBE_DIR/deploy.sh"'], {
      cwd: root, timeout: 7000, stdio: 'ignore', env: { ...process.env, PATH: dir + ':' + process.env.PATH,
        FLOWCUBE_DEPLOY_TIMEOUT_GROUP: '1', PROBE_DIR: dir, PROBE_LOG: log, PROBE_PIDS: pids } })
    assert.equal(r.signal, null, '不应因 Bash 等待内层独立进程组而被强杀')
    assert.equal(r.status, 124)
    const events = fs.readFileSync(log, 'utf8')
    assert.match(events, /cleanup/)
    assert.match(events, /stop_cleanup/)
    const [pid] = JSON.parse(fs.readFileSync(pids, 'utf8'))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } catch (error) {
    failure = error
    failed = true
  }
  // Preserve the existing priority: cleanup failure wins; otherwise rethrow the assertion failure.
  if (fs.existsSync(pids)) for (const pid of JSON.parse(fs.readFileSync(pids, 'utf8'))) {
    try { process.kill(pid, 'SIGKILL') } catch (e) { if (e.code !== 'ESRCH') throw e }
  }
  fs.rmSync(dir, { recursive: true, force: true })
  if (failed) throw failure
})

test('真实 GNU timeout 会终止挂起的 Docker 客户端进程', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-timeout-test-'))
  fs.writeFileSync(path.join(dir, 'docker'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(process.env.PROBE_PID, String(process.pid));setInterval(()=>{},1000);\n`, { mode: 0o755 })
  const pidFile = path.join(dir, 'pid')
  try {
    const started = Date.now()
    const r = spawnSync('bash', ['-c', '. scripts/lib/runtime-guards.sh; DOCKER_COMMAND_TIMEOUT=1 docker info'], {
      cwd: root, encoding: 'utf8', timeout: 5000,
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, PROBE_PID: pidFile } })
    assert.equal(r.status, 124, r.stdout + r.stderr)
    assert.ok(Date.now() - started < 5000)
    const pid = Number(fs.readFileSync(pidFile, 'utf8'))
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

function gate(scenario, credentials = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-gate-test-'))
  fs.mkdirSync(path.join(dir, 'scripts/lib'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'bin'))
  for (const file of ['release-gate.sh', 'lib/runtime-guards.sh']) {
    if (fs.existsSync(path.join(root, 'scripts', file))) fs.copyFileSync(path.join(root, 'scripts', file), path.join(dir, 'scripts', file))
  }
  fs.writeFileSync(path.join(dir, 'docker-compose.yml'), 'services: {}\n')
  const log = path.join(dir, 'commands.jsonl')
  const mock = `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),{spawnSync}=require('node:child_process');
const cmd=path.basename(process.argv[1]),args=process.argv.slice(2),s=process.env.GATE_SCENARIO;
fs.appendFileSync(process.env.GATE_LOG,JSON.stringify([cmd,...args])+'\\n');
if(cmd==='df') console.log('Filesystem 1M-blocks Used Available Use% Mounted on\\nfixture 20000 1000 '+(s==='lowdisk'?100:19000)+' 10% /');
if(cmd==='timeout') {
 if(s==='timeout'&&args[4]==='run') process.exit(124);
 const r=spawnSync(args[3],args.slice(4),{stdio:'inherit'});process.exit(r.status??1);
}
if(cmd==='docker' && args[0]==='run' && s==='failure') process.exit(1);
if(cmd==='docker' && args[0]==='run' && ['SMOKE_LIMITED_USERNAME','SMOKE_LIMITED_PASSWORD'].some(key=>process.env[key]!=='fixture-limited')) process.exit(65);
process.exit(0);
`
  for (const c of ['docker', 'timeout', 'df', 'node', 'flock']) fs.writeFileSync(path.join(dir, 'bin', c), mock, { mode: 0o755 })
  try {
    const result = spawnSync('bash', ['scripts/release-gate.sh'], { cwd: dir, encoding: 'utf8', timeout: 15000,
      env: { ...process.env, PATH: path.join(dir, 'bin') + ':' + process.env.PATH, GATE_SCENARIO: scenario, GATE_LOG: log,
        SMOKE_USERNAME: 'fixture', SMOKE_PASSWORD: 'fixture',
        SMOKE_LIMITED_USERNAME: 'fixture-limited', SMOKE_LIMITED_PASSWORD: 'fixture-limited', ...credentials } })
    return { ...result, commands: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [] }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('两轮浏览器验收均有 CPU、内存、交换、进程上限与容器内外时限', () => {
  const r = gate('success')
  assert.equal(r.status, 0, r.stdout + r.stderr)
  const runs = r.commands.filter(c => c[0] === 'docker' && c[1] === 'run')
  assert.equal(runs.length, 2)
  for (const c of runs) {
    for (const name of ['SMOKE_USERNAME', 'SMOKE_PASSWORD', 'SMOKE_LIMITED_USERNAME', 'SMOKE_LIMITED_PASSWORD']) assert.equal(c[c.indexOf(name) - 1], '-e', `${name} 必须传给 Docker`)
    for (const [flag, value] of [['--cpus', '1'], ['--memory', '1g'], ['--memory-swap', '1g'], ['--pids-limit', '256']]) assert.equal(c[c.indexOf(flag) + 1], value)
    assert.ok(c.includes('--init') && c.includes('--name') && c.includes('timeout'))
  }
  assert.equal(r.commands.filter(c => c[0] === 'timeout' && c[5] === 'run').length, 2)
})

for (const name of ['SMOKE_LIMITED_USERNAME', 'SMOKE_LIMITED_PASSWORD']) {
  test(`发布门禁缺少 ${name} 时在执行 Docker 前拒绝`, () => {
    const result = gate('success', { [name]: '' })
    assert.equal(result.status, 1)
    assert.match(result.stderr, new RegExp(name))
    assert.equal(result.commands.length, 0)
  })
}

for (const scenario of ['timeout', 'failure']) {
  test(`浏览器 ${scenario} 必须失败并清理专属验收容器`, () => {
    const r = gate(scenario)
    assert.notEqual(r.status, 0, r.stdout + r.stderr)
    assert.ok(r.commands.some(c => c[0] === 'docker' && c[1] === 'rm' && c.includes('-f') && c.some(a => a.startsWith('flowcube-gate-'))))
  })
}

test('低空间门禁直接拒绝，绝不自动 prune 或拉浏览器镜像', () => {
  const r = gate('lowdisk')
  assert.notEqual(r.status, 0)
  assert.ok(!r.commands.some(c => c[0] === 'docker' && (c.includes('prune') || c.includes('run'))))
})

for (const scenario of ['success', 'build-fails', 'save-fails', 'wrong-sha', 'outside-ci']) {
  test(`CI 镜像归档 ${scenario}，失败不能产出半成品`, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-image-test-'))
    fs.mkdirSync(path.join(dir, 'scripts'))
    fs.mkdirSync(path.join(dir, 'bin'))
    fs.copyFileSync(path.join(root, 'scripts/build-deploy-images.sh'), path.join(dir, 'scripts/build-deploy-images.sh'))
    const archive = path.join(dir, 'images.tar.gz'), log = path.join(dir, 'commands.jsonl')
    const mock = `#!${process.execPath}
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const cmd=path.basename(process.argv[1]),a=process.argv.slice(2),s=process.env.BUILD_SCENARIO;
fs.appendFileSync(process.env.BUILD_LOG,JSON.stringify([cmd,...a])+'\\n');
if(cmd==='git') console.log((s==='wrong-sha'?'b':'a').repeat(40));
if(cmd==='docker') { if(a[0]==='build'&&s==='build-fails')process.exit(1);if(a[0]==='save'){process.stdout.write('image archive');if(s==='save-fails')process.exit(1);} }
if(cmd==='sha256sum') console.log(crypto.createHash('sha256').update(fs.readFileSync(a[0])).digest('hex')+'  '+a[0]);
`
    for (const c of ['docker', 'git', 'sha256sum']) fs.writeFileSync(path.join(dir, 'bin', c), mock, { mode: 0o755 })
    try {
      const r = spawnSync('bash', ['scripts/build-deploy-images.sh'], { cwd: dir, encoding: 'utf8', timeout: 10000,
        env: { ...process.env, PATH: path.join(dir, 'bin') + ':' + process.env.PATH, GITHUB_SHA: 'a'.repeat(40),
          GITHUB_ACTIONS: scenario === 'outside-ci' ? '' : 'true', DEPLOY_IMAGE_OUTPUT: archive, BUILD_SCENARIO: scenario, BUILD_LOG: log } })
      assert.equal(r.status, scenario === 'success' ? 0 : 1, r.stdout + r.stderr)
      assert.equal(fs.existsSync(archive), scenario === 'success')
      assert.ok(!fs.existsSync(archive + '.partial'))
      const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse)
      if (scenario === 'success') {
        assert.equal(gunzipSync(fs.readFileSync(archive)).toString(), 'image archive')
        const builds = calls.filter(c => c[0] === 'docker' && c[1] === 'build')
        assert.equal(builds.length, 2)
        for (const c of builds) {
          assert.ok(c.includes('linux/amd64') && c.includes('org.opencontainers.image.revision=' + 'a'.repeat(40)))
        }
      } else if (scenario === 'wrong-sha' || scenario === 'outside-ci') assert.ok(!calls.some(c => c[0] === 'docker'))
    } finally { fs.rmSync(dir, { recursive: true, force: true }) }
  })
}

// 2026-09-19 实测：服务器磁盘低于 6 GiB 时，Deploy 步骤的预检 `test "$(df -Pm …)" -ge 6144`
// 只会让 ssh 返回 1、一行输出都没有——与「SSH 连不上/密钥失效」在日志里完全一样。11:04 起连续
// 3 轮部署都以「##[endgroup] 之后 3~4 秒静默 exit 1」失败，只能靠事后逐轮推断才知道是磁盘不足，
// 连「服务器还剩多少空间」都拿不到。所以预检必须先打印实际余量再判定，并让三种失败可区分
//（磁盘不足 / SSH 取不到 / df 返回空）。反向验证：退回 `test … -ge 6144`、或把 awk 的
// NF<2 分支改回 `exit 1`（会被 END 的 exit 覆盖成 0），本断言都必须失败。
test('部署磁盘预检失败必须自解释（打印实际余量，不得静默 exit 1）', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const step = workflow.jobs.deploy.steps.find(s => s.name === 'Deploy backend and frontend on server')
  assert.ok(step && step.run, '找不到 Deploy 步骤的 run 脚本')
  const run = step.run
  assert.match(run, /DISK_USAGE="\$\(/, '预检必须把 df 结果存进变量，才能打印出来')
  assert.match(run, /echo "服务器可用空间/, '预检必须先打印实际余量')
  assert.match(run, /df -Pm \/tmp/, '预检必须同时检查 /tmp 与 APP_PATH')
  assert.match(run, /低于部署预检下限 6144MB/, '余量不足必须给出指向磁盘的可执行提示')
  assert.match(run, /无法读取服务器磁盘余量/, 'SSH 取不到余量时必须与「磁盘不足」区分开')
  assert.match(run, /没有拿到可用空间/, 'df 返回空或格式异常也必须失败，不能静默放行')
  assert.match(run, /bad = 1; next \}/, 'NF<2 分支必须置 bad 后 next：直接 exit 会被 END 的 exit 覆盖成 0')
  assert.match(run, /END \{ exit bad \? 1 : 0 \}/, '最终退出码必须由统一判定给出')
  assert.ok(!/test \\?\$\(df -Pm/.test(run), '不得退回 `test "$(df -Pm …)" -ge 6144` 的静默形态')
})

// 2026-09-19 实测：桌面发布把中转目录建在服务器 `/tmp/flowcube-desktop-release/${tag}`，却从不清理，
// v0.9.13–v0.9.25 累积到 1.3G；而 /tmp 与 /opt/flowcube 同处根分区，把上传前的 6144MB 余量门禁一点点
// 吃到只剩 24MB（6120MB），连续 4 轮部署在上传任何字节之前被拒绝。中转目录只服务本次上传
//（release-desktop.js 以只读方式挂载它），必须保证**任何退出路径**都清理——包括 scp 或发布中途失败。
// 反向验证：去掉 `trap ... EXIT`、或让 cleanup 不真的 rm，本断言都必须失败。
test('桌面发布必须清理服务器侧中转目录（防 /tmp 长期累积吃掉部署余量）', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/build-desktop.yml'), 'utf8'))
  const steps = Object.values(workflow.jobs).flatMap(j => j.steps || [])
  const step = steps.find(s => s.name === 'Publish EXE to canonical download directory')
  assert.ok(step && step.run, '找不到「Publish EXE to canonical download directory」步骤')
  assert.match(step.run, /bash scripts\/publish-desktop-workflow\.sh/)
  const run = fs.readFileSync(path.join(root, 'scripts/publish-desktop-workflow.sh'), 'utf8')
  function verifyStaging(source) {
    const script = source.split('\n').filter(line => !/^\s*#/.test(line)).join('\n')
    const mkdir = script.indexOf("remote_tmp=$(ssh_remote 'umask 077; mktemp -d /tmp/flowcube-desktop-release.XXXXXXXXXX')")
    const validate = script.indexOf('[[ "$remote_tmp" =~ ^/tmp/flowcube-desktop-release\\.[a-zA-Z0-9]{10}$ ]] ||')
    const trap = script.indexOf('trap cleanup_remote_tmp EXIT')
    const upload = script.search(/^(?:timeout[^\n]*\bscp\b|bash scripts\/transfer-release-asset\.sh)/m)
    assert.ok(mkdir >= 0 && mkdir < validate && validate < trap && trap < upload,
      '必须先建私有 mktemp 目录并校验返回路径，注册 EXIT 清理后才能上传')
    const cleanup = /^cleanup_remote_tmp\(\) \{([\s\S]*?)^\}/m.exec(script)?.[1] ?? ''
    assert.match(cleanup, /^\s*ssh_remote "rm -rf '\$remote_tmp'"/m, 'EXIT 清理只删除本次远端目录')
  }
  verifyStaging(run)
  assert.throws(() => verifyStaging(run.replace('trap cleanup_remote_tmp EXIT', '')), assert.AssertionError)
  assert.throws(() => verifyStaging(run.replace('trap cleanup_remote_tmp EXIT', 'bash scripts/transfer-release-asset.sh\ntrap cleanup_remote_tmp EXIT')), assert.AssertionError)
  assert.throws(() => verifyStaging(run.replace("rm -rf '$remote_tmp'", 'true')), assert.AssertionError)
})

// 2026-09-22：上传是八片同时开始，不能只放宽整批预算却让每片先在 900 秒被杀。
// 部署外层还必须容纳合并、等锁与回退宽限；仅相加上传与 server-update 会漏算。
// 反向验证：PART_TIMEOUT 退回 900、删掉分片/合并、降低步骤或 job 预算，均必须失败。
test('镜像上传必须分片并行，且步骤/job 预算覆盖完整部署与回退', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const job = workflow.jobs.deploy
  assert.ok(job, '未找到 deploy job')

  const step = job.steps.find(s => s.name === 'Deploy backend and frontend on server')
  assert.ok(step, '未找到「Deploy backend and frontend on server」步骤')
  const script = String(step.run)

  const outer = script.match(/timeout\s+-k\s+\d+\s+(\d+)\s+bash\s+scripts\/server-update\.sh/)
  assert.ok(outer, '未找到 server-update.sh 的外层超时配置')
  const outerSeconds = Number(outer[1])

  // docker load 仍是慢盘上的关键环节，保留一条下限守护（改动它要显式说明理由）。
  const update = fs.readFileSync(path.join(root, 'scripts/server-update.sh'), 'utf8')
  const load = update.match(/DOCKER_COMMAND_TIMEOUT=(\d+)\s+docker load/)
  assert.ok(load, '未找到 docker load 的 DOCKER_COMMAND_TIMEOUT')
  assert.ok(Number(load[1]) >= 600,
    `docker load 时限 ${load[1]}s 过低：慢盘首次加载新镜像可能超过 10 分钟`)

  const streams = script.match(/UPLOAD_STREAMS=(\d+)/)
  assert.ok(streams, '未找到 UPLOAD_STREAMS：镜像上传必须分片并行（单连接跨境吞吐已被压到 66 KB/s）')
  const streamsCount = Number(streams[1])
  assert.ok(streamsCount >= 4,
    `并行度 ${streamsCount} 过低：慢速跨境 SCP 的兜底路径必须保留并行传输，不能用反向下载速率推算上传预算`)

  const partTimeout = script.match(/PART_TIMEOUT=(\d+)/)
  assert.ok(partTimeout, '未找到 PART_TIMEOUT：必须给单个分片显式时限')
  const partSeconds = Number(partTimeout[1])
  assert.ok(partSeconds >= 600,
    `单分片时限 ${partSeconds}s 过低：每个分片约「归档 ÷ 并行度」（当前归档约 192MB），按最差实测速率也要留足余量`)

  const budget = script.match(/UPLOAD_BUDGET=(\d+)/)
  assert.ok(budget, '未找到 UPLOAD_BUDGET：整批上传必须有墙钟上限')
  const budgetSeconds = Number(budget[1])
  assert.ok(budgetSeconds >= partSeconds,
    `整批上限 ${budgetSeconds}s 不得小于单分片上限 ${partSeconds}s：否则批量 xargs 会先被杀，单分片时限形同虚设`)
  // 八片同时开始、没有分片重试；单片必须能使用整批的预算。
  // 反向验证：PART_TIMEOUT 退回 900、UPLOAD_BUDGET 保持 2700 时必须失败。
  assert.equal(partSeconds, budgetSeconds, '单片先超时会让整批预算失效；并发上传的单片与整批须使用相同预算')

  const splitBytes = script.match(/split\s+-b\s+"\$PART_BYTES"/)
  assert.ok(splitBytes, '未找到按字节切分（split -b "$PART_BYTES"）：分片不改变归档字节是 sha256 校验不变的前提')
  const merge = script.match(/cat\s+'\$PARTS_DIR'\/part-\*\s*>/)
  assert.ok(merge, '未找到服务器端按序合并（cat "$PARTS_DIR"/part-* > 归档）')

  const stepSeconds = Number(step['timeout-minutes']) * 60
  assert.ok(Number.isFinite(stepSeconds) && stepSeconds > 0, 'Deploy 步骤必须显式声明 timeout-minutes')
  const lockSeconds = Number(script.match(/flock -w (\d+) 9/)[1])
  const mergeTiming = script.match(/MERGED_BYTES=\$\(timeout -k (\d+) (\d+) ssh/)
  const rollbackGrace = Number(script.match(/timeout -k (\d+) \d+ bash scripts\/server-update\.sh/)[1])
  const mergeSeconds = Number(mergeTiming[1]) + Number(mergeTiming[2])
  const receiveTimeout = Number(script.match(/timeout -k 10 (\d+) ssh[^\n]*\\/)[1])
  const receiver = fs.readFileSync(path.join(root, 'scripts/receive-deploy-artifact.py'), 'utf8')
  const relayWait = Number(receiver.match(/def wait_for_relay\([^\n]*timeout=(\d+)/)[1])
  assert.ok(receiveTimeout >= relayWait + 160 + 30, '远程接收预算须覆盖中转窗口、HTTPS 超时与校验')
  const requiredSeconds = budgetSeconds + outerSeconds + rollbackGrace + lockSeconds + mergeSeconds + 300 + receiveTimeout + 45
  assert.ok(stepSeconds > requiredSeconds,
    `Deploy 步骤须覆盖上传、合并、等锁、部署及回退宽限和预检，至少 ${requiredSeconds}s，当前 ${stepSeconds}s`)

  const jobSeconds = Number(job['timeout-minutes']) * 60
  const declared = job.steps.reduce((sum, s) => sum + (Number(s['timeout-minutes']) || 0) * 60, 0)
  assert.ok(jobSeconds > declared,
    `job 上限 ${jobSeconds}s 必须大于各步骤声明上限之和 ${declared}s，否则 job 级会先被强杀`)
})

// 执行 workflow 原始 Bash，只替换网络边界：bash -n 无法发现续行中插入注释的问题。
// 反向验证：把注释放回 ssh 的反斜杠续行中，远程命令将缺失，本测试必须失败。
test('浏览器部署清理必须把本次归档和分片目录作为远程命令传给 SSH', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const step = workflow.jobs.deploy.steps.find(s => s.name === "Remove this run's temporary upload")
  assert.match(step.if, /always\(\)/)
  const script = step.run.replace(/\$\{\{[^}]+\}\}/g, 'fixture')
  const stub = `timeout() { shift 3; "$@"; }
ssh() { printf 'REMOTE_COMMAND=%s\\n' "\${@: -1}"; }
`
  const result = spawnSync('bash', ['--noprofile', '--norc', '-e', '-o', 'pipefail', '-c', stub + script], {
    encoding: 'utf8', timeout: 5000,
    env: { PATH: process.env.PATH, GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stderr, '')
  assert.doesNotMatch(result.stdout, /::warning::/)
  assert.match(result.stdout, /REMOTE_COMMAND=.*rm -f \/tmp\/flowcube-images-12345-2\.tar\.gz/)
  assert.match(result.stdout, /flowcube-pda-bootstrap-12345-2\.sh/)
  assert.match(result.stdout, /rm -rf \/tmp\/flowcube-image-parts-12345-2/)
})

test('PDA 等待步骤必须容得下浏览器部署 job，且不占服务器部署组', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const browser = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/deploy-browser.yml'), 'utf8'))
  const pda = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/build-pda-apk.yml'), 'utf8'))
  const waiter = pda.jobs['wait-browser']
  const step = waiter.steps.find(s => /wait-release-checks/.test(s.run || ''))
  assert.ok(step['timeout-minutes'] > browser.jobs.deploy['timeout-minutes'], 'PDA 不能在允许的浏览器部署时间内提前超时')
  assert.equal(waiter.concurrency, undefined)
})

// 2026-09-18 实测：`smokeTestKit` 用 `3100 + Math.random()*1000` 自选测试服务端口，而该范围
// **包含 3306**——CI 的 MySQL 正好监听 3306，随机命中即 `EADDRINUSE: address already in use :::3306`；
// 它启动时又没指定 host，可能只绑到 IPv6 `::` 而 baseUrl 固定走 127.0.0.1，表现为 `TypeError: fetch failed`。
// 两者都只在 CI 偶发（约 1/1000），且失败步骤每次都不同，极难复现——连续两次发版都被它拦下。
// 其余 10 个 smoke 套件一直是 `app.listen(0, '127.0.0.1')`。此断言钉住正确写法，避免再退回自选端口。
test('测试服务端口必须交给 OS 分配并绑定回环 IPv4（禁止自选端口范围）', () => {
  // 契约测试先去注释：说明本问题的注释里就写着那个错误写法，不去掉会自我误报。
  // 只剔除整行注释——按 `//` 全剔会连带砍掉 URL 字面量里的 `//`（如 `http://127.0.0.1`）。
  const code = fs.readFileSync(path.join(root, 'tests/helpers/smokeTestKit.js'), 'utf8')
    .split('\n').filter(line => !/^\s*\/\//.test(line)).join('\n')
  assert.ok(!/3100\s*\+\s*Math\.floor\(/.test(code),
    'smokeTestKit 不得用 3100+random 自选端口：该范围包含 3306（CI 的 MySQL 端口），会随机 EADDRINUSE')
  assert.ok(code.includes("'127.0.0.1'"),
    "smokeTestKit 必须显式绑定 '127.0.0.1'，否则可能只绑 IPv6 而 baseUrl 走 IPv4（fetch failed）")
  assert.ok(code.includes('server.address().port'),
    'baseUrl 的端口必须取自 server.address().port，而不是自己记的常量')
})

test('库存集成测试异常必须在关闭资源后返回失败，不能以先前的断言数报成功', () => {
  const script = `
    const kit = require.resolve('./tests/helpers/smokeTestKit')
    require.cache[kit] = { loaded: true, exports: {
      createLogger: () => ({ assert() {}, summary: () => ({ failed: 0 }) }),
      prepareSmokeContext: async () => ({ close: async () => console.log('FIXTURE_CLOSED') }),
      login: async () => { throw new Error('FIXTURE_INTERRUPTED') },
    } }
    require('./tests/integration.test')
  `
  const child = spawnSync(process.execPath, ['-e', script], { cwd: root, timeout: 5000, encoding: 'utf8' })
  assert.ifError(child.error)
  assert.match(child.stdout, /FIXTURE_CLOSED/)
  assert.equal(child.status, 1)
  assert.match(child.stderr, /Error: FIXTURE_INTERRUPTED/)
})

test('集成及冒烟测试不得在 finally 内直接退出进程，避免未捕获异常被报告为成功', () => {
  const ts = require('../frontend/node_modules/typescript')
  function exitsInCleanup(name, text) {
    const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
    const found = []
    function visit(node, cleanup = false) {
      if (ts.isFunctionLike(node)) cleanup = false
      if (ts.isBlock(node) && ts.isTryStatement(node.parent) && node === node.parent.finallyBlock) cleanup = true
      if (cleanup && ts.isCallExpression(node) && node.expression.getText(file) === 'process.exit') {
        found.push(name + ':' + (file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1))
      }
      ts.forEachChild(node, child => visit(child, cleanup))
    }
    visit(file)
    return found
  }
  assert.deepEqual(exitsInCleanup('bad', 'try { run() } finally { close(); if (ok) process.exit(0) }'), ['bad:1'])
  assert.deepEqual(exitsInCleanup('good', 'try { run() } finally { close() } process.exit(code)'), [])
  const files = fs.readdirSync(__dirname).filter(name => name === 'integration.test.js' || name.endsWith('.smoke.test.js'))
  assert.ok(files.includes('integration.test.js') && files.includes('print-barcode-void.smoke.test.js'))
  assert.deepEqual(files.flatMap(name => exitsInCleanup(name, fs.readFileSync(path.join(__dirname, name), 'utf8'))), [])
})

// 2026-09-18 结构性修复的守卫：`Build PDA APK` 曾在 workflow 级持有 `flowcube-server-deploy`
// 部署组，而它的 build job 里含「等本提交浏览器部署成功」——浏览器部署要同一个组，
// 于是 **PDA 等浏览器部署、浏览器部署等 PDA 释放组**，形成环状自锁。GitHub 不会报错，
// 只表现为 `Deploy Browser App` 长期 pending（v0.9.23 实操踩到，只能人工 cancel 让路）。
//
// 不变量：**「等待」与「持有部署锁」不得出现在同一个 job 里**，且部署组只能由真正
// 需要 SSH 发布的那一步持有。这条关系适合机械守住——它太容易被下一次"顺手挪个步骤"破坏。
test('PDA 工作流不得让「等浏览器部署」与「持有部署组」落在同一个 job（防自锁）', () => {
  const DEPLOY_GROUP = 'flowcube-server-deploy'
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/build-pda-apk.yml'), 'utf8'))

  // workflow 级 concurrency 会把整条流水线都关进部署组，等待步骤自然也被关进去。
  const topGroup = workflow.concurrency && workflow.concurrency.group
  assert.notEqual(topGroup, DEPLOY_GROUP,
    `build-pda-apk.yml 不得在 workflow 级持有 ${DEPLOY_GROUP}：那会把「等浏览器部署」也关进部署组，重新形成自锁`)

  let holderCount = 0
  const selfLocked = []
  for (const [name, job] of Object.entries(workflow.jobs || {})) {
    const group = job.concurrency && job.concurrency.group
    const holdsDeployLock = group === DEPLOY_GROUP
    if (holdsDeployLock) holderCount += 1
    const waitsForBrowser = (job.steps || []).some(step => /wait-release-checks/.test(String(step.run || '')))
    if (waitsForBrowser && holdsDeployLock) selfLocked.push(name)
  }

  assert.deepEqual(selfLocked, [],
    `这些 job 既等待浏览器部署又持有 ${DEPLOY_GROUP}，会与 Deploy Browser App 互相等待：${selfLocked.join(', ')}`)
  // 部署组必须有且只有一个持有者（真正的发布步骤），否则'等待'可能悄悄挪回持有者身边。
  assert.equal(holderCount, 1,
    `应当恰好有一个 job 持有 ${DEPLOY_GROUP}（发布临界区），实际 ${holderCount} 个`)

  // 反向确认：等待步骤确实存在且不持有部署组，避免上面因为"把等待删了"而恒真。
  const waiter = Object.entries(workflow.jobs || {})
    .find(([, job]) => (job.steps || []).some(step => /wait-release-checks/.test(String(step.run || ''))))
  assert.ok(waiter, '找不到执行 wait-release-checks 的 job：等待门禁不允许被删除，只允许搬家')
  assert.notEqual(waiter[1].concurrency && waiter[1].concurrency.group, DEPLOY_GROUP,
    `等待浏览器部署的 job（${waiter[0]}）不得持有 ${DEPLOY_GROUP}`)
})

test('PDA 原生扫码单元测试必须在正式 APK 构建前运行', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/build-pda-apk.yml'), 'utf8'))
  const steps = workflow.jobs['build-pda'].steps || []
  const testIndex = steps.findIndex(step => String(step.run || '').includes(':app:testDebugUnitTest'))
  const buildIndex = steps.findIndex(step => String(step.run || '').includes('assembleRelease'))
  assert.ok(testIndex >= 0 && testIndex < buildIndex, 'Android 单元测试必须在正式 APK 构建前通过')
})

function readWorkflow(file) {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  return yaml.load(fs.readFileSync(file, 'utf8'))
}

function verifyPrGate(workflow, name) {
  const trigger = workflow.on?.pull_request
  assert.ok(trigger?.branches?.includes('main') && !trigger.paths && !trigger['paths-ignore'] && !trigger.types,
    `${name} 必须覆盖目标为 main 的 PR`)
  const gate = workflow.jobs['pr-gate']
  assert.ok(gate, `缺少 ${name}`)
  assert.equal(gate.name, name)
  assert.match(gate.if || '', /^\$\{\{\s*always\(\) && github\.event_name == 'pull_request'\s*\}\}$/,
    `${name} 必须在 PR 依赖 job 失败或被跳过时仍然评估`)
  assert.ok(Array.isArray(gate.needs))
  assert.deepEqual([...gate.needs].sort(), Object.keys(workflow.jobs).filter(id => id !== 'pr-gate').sort(),
    `${name} 必须等待全部依赖`)
  assert.ok(propagatesFailure(gate['continue-on-error']))
  for (const id of gate.needs) {
    const job = workflow.jobs[id]
    assert.ok(onEveryPr(job.if) && propagatesFailure(job['continue-on-error']), `${name} 的依赖 ${id} 必须在 PR 执行并传播失败`)
  }
  if (name === 'Tests PR Gate') {
    const runnableJobs = new Set(reachableWorkflowCommands(workflow).map(entry => entry.jobName))
    for (const id of gate.needs) assert.ok(runnableJobs.has(id), `${name} 的依赖 ${id} 缺少有效测试命令`)
  } else {
    verifySecurityJobs(workflow.jobs)
  }
  assert.equal(gate.steps?.length, 1)
  const [step] = gate.steps
  assert.ok(onEveryPr(step.if) && propagatesFailure(step['continue-on-error']))
  assert.equal(step.shell, 'bash')
  assert.equal(step.env?.REQUIRED_RESULTS, '${{ toJSON(needs.*.result) }}')
  assert.equal(step.run?.trim(), 'jq -e \'type == "array" and length > 0 and all(.[]; . == "success")\' <<< "$REQUIRED_RESULTS"')
}

function verifySecurityJobs(jobs) {
  const requiredStep = (id, name, condition) => {
    const step = jobs[id]?.steps?.find(candidate => candidate.name === name)
    assert.ok(step && propagatesFailure(step['continue-on-error']), `${id} 缺少必跑步骤 ${name}`)
    if (condition) assert.equal(step.if, condition)
    else assert.ok(onEveryPr(step.if), `${id} 的 ${name} 不能跳过`)
    return step
  }
  const license = requiredStep('gitleaks', 'Detect Gitleaks license')
  assert.equal(license.id, 'license')
  assert.match(license.run || '', /^if \[ -n "\$GITLEAKS_LICENSE" \]; then echo "enabled=true" >> "\$GITHUB_OUTPUT"; else echo "enabled=false" >> "\$GITHUB_OUTPUT"; fi$/)
  const scanner = requiredStep('gitleaks', 'Run Gitleaks', "steps.license.outputs.enabled == 'true'")
  assert.match(scanner.uses || '', /^gitleaks\/gitleaks-action@[a-f0-9]{40}$/)
  const fallback = requiredStep('gitleaks', 'Fallback gitleaks (Docker)', "steps.license.outputs.enabled != 'true'")
  assert.match(fallback.run || '', /^\s*docker run --rm .+\\$/m)
  assert.match(fallback.run || '', /^\s*ghcr\.io\/gitleaks\/gitleaks@sha256:[a-f0-9]{64} detect \\$/m)
  const audit = requiredStep('npm-audit', 'Audit dependencies and enforce result integrity')
  assert.deepEqual([...jobs['npm-audit'].strategy.matrix.target].sort(), ['backend', 'desktop', 'frontend', 'scripts/browser-smoke'])
  assert.match(audit.run || '', /^npm --prefix \$\{\{ matrix\.target \}\} audit --json .* > audit-report\.json$/m)
  assert.match(audit.run?.trim() || '', /\nnode scripts\/check-npm-audit\.js audit-report\.json "\$AUDIT_EXIT"$/)
  const inventory = requiredStep('sensitive-files', 'Check for tracked secrets')
  assert.match(inventory.run || '', /^\s*result=\$\(git ls-files "\$pattern" /m)
  assert.match(inventory.run?.trim() || '', /\nexit "\$ISSUES"$/)
}

test('真实工作流的同一步骤注释、留空、失活或掩盖失败时不能计入 CI', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/test.yml'), 'utf8')
  const command = 'npm run release:check-downloads'
  const required = `        run: ${command}`
  function verify(source) {
    assert.ok(reachableWorkflowCommands(yaml.load(source)).some(entry => entry.command === command),
      `${command} 必须实际执行并传播失败`)
  }
  verify(workflow)
  for (const replacement of [
    `        # run: ${command}`,
    '        run: ""',
    `${required}\n        if: ${'${{ false }}'}`,
    `${required}\n        if: ${'${{ failure() }}'}`,
    `${required}\n        continue-on-error: true`,
    `${required} || true`,
    `        run: |\n          # ${command}\n          echo skipped`,
    `        run: |\n          exit 0\n          ${command}`,
  ]) {
    assert.throws(() => verify(workflow.replace(required, replacement)), /必须实际执行/, replacement)
  }
  const brokenJob = workflow.replace('  static:\n', '  static:\n    if: false\n')
  assert.throws(() => verify(brokenJob), /必须实际执行/)
})

test('两项 PR Gate 均等待全部依赖，并拒绝失败、取消、跳过及空结果', () => {
  const gateNames = { 'test.yml': 'Tests PR Gate', 'security-scan.yml': 'Security Scan PR Gate' }
  for (const [file, name] of Object.entries(gateNames)) {
    const workflow = readWorkflow(path.join(root, '.github/workflows', file))
    verifyPrGate(workflow, name)
    const { jobs } = workflow
    const gate = jobs['pr-gate']
    for (const change of [
      broken => { delete broken['pr-gate'] },
      broken => { broken['pr-gate'].needs.pop() },
      broken => { broken[gate.needs[0]].if = false },
      broken => { broken[gate.needs[0]]['continue-on-error'] = true },
      broken => { delete broken[gate.needs[0]] },
      broken => { delete broken['pr-gate'].if },
      broken => { broken['pr-gate'].steps[0].if = false },
      broken => { broken['pr-gate'].steps[0].run = '# ' + gate.steps[0].run },
      broken => { broken['pr-gate'].steps[0].run += ' || true' },
      broken => { broken['pr-gate'].steps[0].env.REQUIRED_RESULTS = '["success"]' },
    ]) {
      const broken = structuredClone(jobs)
      change(broken)
      assert.throws(() => verifyPrGate({ ...workflow, jobs: broken }, name), { code: 'ERR_ASSERTION' })
    }
    if (name === 'Security Scan PR Gate') {
      const broken = structuredClone(jobs)
      broken['npm-audit'].steps.find(step => step.name === 'Audit dependencies and enforce result integrity').if = false
      assert.throws(() => verifyPrGate({ ...workflow, jobs: broken }, name), /不能跳过/)
    }
    assert.throws(() => verifyPrGate({ ...workflow, on: { pull_request: { branches: ['unrelated'] } }, jobs }, name), /必须覆盖/)
    for (const [results, expected] of [
      [Array(gate.needs.length).fill('success'), 0],
      [['success', 'failure'], 1],
      [['success', 'cancelled'], 1],
      [['success', 'skipped'], 1],
      [[], 1],
      [{ result: 'success' }, 1],
    ]) {
      const checked = spawnSync('bash', ['-eo', 'pipefail', '-c', gate.steps[0].run], {
        env: { ...process.env, REQUIRED_RESULTS: JSON.stringify(results) }, encoding: 'utf8', timeout: 5000,
      })
      assert.equal(checked.status, expected, `${name} ${JSON.stringify(results)}: ${checked.stderr}`)
    }
  }
})

// 2026-09-19 发现：`scripts/check-deprecated-downloads.js` 早就存在，package.json 也声明了
// `release:check-downloads`，但**没有任何 workflow 跑过它**——于是「backend/downloads/ 已废弃、
// 不得提交发布文件」这条写在 AGENTS.md 里的规则，实际上没有任何一处会拦。
//
// 这条守卫最容易失效的地方不是脚本逻辑，而是「没人执行」：脚本本身是对的（反向验证过：
// `git add -f` 一个安装包进去，脚本 exit 1），却因为 `.gitignore` 让 git status 看不见普通提交，
// 只有真的跑起来才有意义。同类前车之鉴是那些"写了但没接线"的孤儿测试。故此断言把
// 「脚本存在 + package.json 声明 + 至少一条 CI 步骤真的执行」三者钉在一起。
test('废弃 downloads 守卫必须有 CI 执行入口（防「脚本写了但从没人跑」）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const command = 'npm run release:check-downloads'
  assert.ok(pkg.scripts && pkg.scripts['release:check-downloads'],
    'package.json 必须保留 release:check-downloads 脚本')

  const scriptPath = path.join(root, 'scripts/check-deprecated-downloads.js')
  assert.ok(fs.existsSync(scriptPath), 'scripts/check-deprecated-downloads.js 必须存在')

  const workflow = readWorkflow(path.join(root, '.github/workflows/test.yml'))
  assert.ok(reachableWorkflowCommands(workflow).some(entry => entry.command === command && entry.jobName === 'static'),
    `Tests static job 必须执行 ${command} 并传播失败`)

  // 反向确认脚本不是空壳：它必须真的检查 git 视角下的该目录，否则接线也只是"跑了个寂寞"。
  const source = fs.readFileSync(scriptPath, 'utf8')
  assert.ok(/git\(\[\s*['"]ls-files['"]/.test(source),
    '废弃 downloads 守卫必须检查 git ls-files（`git add -f` 是 .gitignore 拦不住的唯一危险路径）')
  assert.ok(source.includes('backend/downloads'),
    '废弃 downloads 守卫必须检查 backend/downloads 目录')
})

// 2026-09-19：`smoke:atp` 守的是销售预计库存（ATP）——「采购预计量能否被占库、取消/短装前必须
// 先解绑」这类规则，AGENTS.md §7 明确写着「规则与回归见 expectedStock.js、sale-atp.smoke.test.js」，
// 但该套件从未出现在任何 workflow 里：8 条断言只在有人手工执行时才跑。CI 全绿时看不出任何异常，
// 这正是 2026-09-18 审计记下的那类「写了但没接线」缺陷（同批还有孤儿测试与废弃目录守卫）。
//
// 不变量：**每个 smoke:*/test:* 脚本都必须能在 CI 里被跑到**，除非在下面的豁免表里并写明理由。
// 豁免表双向断言——新出现的未接线脚本会失败，已经接线的旧豁免也会失败，防止表腐烂成"什么都豁免"。
test('每个 smoke/test 脚本必须在 CI 里跑得到（未接线须显式豁免并写明理由）', () => {
  const EXEMPTIONS = {
    'smoke:pages': 'CUA 页面验收，需要在线前端与测试账号凭据，不属于离线门禁',
    'smoke:reconciliation': '需要在线 baseUrl、SMOKE_USERNAME/PASSWORD 与 playwright，属实机验收',
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const workflow = readWorkflow(path.join(root, '.github/workflows/test.yml'))
  const ownedRunner = fs.readFileSync(path.join(root, 'scripts/repair-smoke-ephemeral.sh'), 'utf8')
  const isReached = workflowScriptReachability({ scripts: pkg.scripts, workflow, ownedRunner })

  for (const name of ['smoke:legacy-receivable-repair', 'smoke:purchase-repair']) {
    assert.ok(isReached(name), name + ' 必须由独占实例串行执行')
    const missing = ownedRunner.split('\n').filter(line => line.trim() !== 'run_smoke ' + name).join('\n')
    assert.equal(workflowScriptReachability({ scripts: pkg.scripts, workflow, ownedRunner: missing })(name), false)
  }
  const testScripts = Object.keys(pkg.scripts).filter(k => /^(smoke|test):/.test(k))
  assert.ok(testScripts.length > 50, `smoke/test 脚本数量异常（${testScripts.length}），检查 package.json 是否被改动`)

  const uncovered = testScripts.filter(name => !isReached(name))
  const unexpected = uncovered.filter(name => !EXEMPTIONS[name])
  const staleExemptions = Object.keys(EXEMPTIONS).filter(name => isReached(name))

  for (const [name, reason] of Object.entries(EXEMPTIONS)) {
    assert.ok(pkg.scripts[name], `豁免表里的 ${name} 已不存在，请删除该条豁免`)
    assert.ok(String(reason).length >= 10, `豁免 ${name} 必须写明可核对的理由`)
  }
  assert.deepEqual(unexpected, [],
    `这些测试脚本没有任何 workflow 会执行，等于只在手工跑时才有意义：${unexpected.join(', ')}。`
    + '请接进 CI，或在豁免表里写明理由')
  assert.deepEqual(staleExemptions, [],
    `这些脚本已经接进 CI，豁免条目必须删除（否则豁免表会腐烂成"什么都豁免"）：${staleExemptions.join(', ')}`)
})

test('AST 契约扫描器须在同一 job 安装前端 TypeScript 依赖后执行', () => {
  const workflow = readWorkflow(path.join(root, '.github/workflows/test.yml'))
  const scannerCommands = new Set([
    'npm run test:copy-conventions',
    'npm run test:qty-precision-coverage',
    'node --test tests/pda-only-client-header.test.js',
    'npm run test:contract-scanners',
    'npm run test:route-permission-contract',
    'npm run test:finance-lock-order',
    'npm run test:stock-cache-write',
    'npm run test:sql-identifier',
    'npm run test:api-route-contract',
    'npm run test:query-loop',
    'npm run test:frontend-polling-contract',
  ])
  const installsFrontend = command => /^npm (?:--prefix frontend ci|ci --prefix frontend)(?: --ignore-scripts)?$/.test(command)
  function verify(jobs) {
    for (const [name, job] of Object.entries(jobs)) {
      let installed = false
      for (const step of job.steps || []) {
        const commands = (step.run || '').split(/\n|\s+&&\s+/).map(command => command.trim())
        for (const command of commands) {
          if (installsFrontend(command) && onEveryPr(step.if) && propagatesFailure(step['continue-on-error'])) installed = true
          if (scannerCommands.has(command)) assert.ok(installed, `${name} 的 ${command} 前必须安装 frontend 的 TypeScript 依赖`)
        }
      }
    }
  }
  verify(workflow.jobs)
  for (const jobName of ['static', 'regression']) {
    const broken = structuredClone(workflow.jobs[jobName])
    broken.steps = broken.steps.filter(step => !installsFrontend((step.run || '').trim()))
    assert.throws(() => verify({ [jobName]: broken }), new RegExp(jobName + '.*TypeScript'))
  }
  for (const command of scannerCommands) {
    const steps = [{ run: command }, { run: 'npm --prefix frontend ci' }]
    assert.throws(() => verify({ scanner: { steps } }), /TypeScript/, command + ' 先执行必须失败')
  }
})

test('QA角色撤权实库反例与空库初始化在独立CI job中实际执行且不得跳过', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const workflow = yaml.load(fs.readFileSync(path.join(root, '.github/workflows/test.yml'), 'utf8'))
  const job = workflow.jobs['qa-role-upgrade']
  assert.ok(job, '岗位权限实库回归必须独立于可能提前失败的回归门禁')
  assert.equal(job.env.NODE_ENV, 'test')
  assert.equal(job.env.DB_HOST, '127.0.0.1')
  assert.equal(job.env.DB_NAME, 'flowcube_qa_roles_test')
  assert.ok(job.services.mysql)
  const setup = job.steps.find(s => s.run === 'node tests/helpers/prepareQaRoleTestDatabase.js')
  const runtime = job.steps.find(s => s.run === 'npm run smoke:qa-role-upgrade')
  assert.ok(setup && runtime, '必须先装载认可合成基线，再运行真实MySQL/HTTP反例')
  for (const step of [setup, runtime]) {
    assert.equal(step.if, undefined, '不可用条件跳过关键反例')
    assert.notEqual(step['continue-on-error'], true)
  }
  assert.ok(job.steps.indexOf(setup) < job.steps.indexOf(runtime))
  const scripts = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).scripts
  for (const file of ['qa-role-migration.smoke.test.js', 'qa-role-concurrency.smoke.test.js', 'qa-new-database.smoke.test.js']) {
    assert.ok(scripts['smoke:qa-role-upgrade']?.includes(`tests/${file}`), `CI必须实际执行${file}`)
  }
})

function loadWorkflow(file) {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  return yaml.load(fs.readFileSync(path.join(root, '.github/workflows', file), 'utf8'))
}

test('诊断参数经本地校验后逐项传递，checkout 不保留凭据', () => {
  const { steps } = loadWorkflow('server-diagnostics.yml').jobs.diagnose
  const checkout = steps.find(s => s.uses?.startsWith('actions/checkout@'))
  assert.equal(checkout.with?.['persist-credentials'], false)
  const validation = steps.find(s => s.name === 'Validate diagnostic arguments')
  const connect = steps.find(s => s.id === 'ssh_trust')
  assert.ok(validation && steps.indexOf(validation) < steps.indexOf(connect))
  const collect = steps.find(s => s.name === 'Collect read-only diagnostics')
  const source = collect.run.replace(/^\s*#.*$/gm, '')
  function verifyTransport(script) {
    assert.match(script, /mapfile -t diagnostic_args < "\$RUNNER_TEMP\/diagnostic-arguments"/)
    assert.match(script, /bash -s -- "\$\{diagnostic_args\[@\]\}" <<'REMOTE'/)
    assert.doesNotMatch(script, /\$\{\{|\$DU_PATHS/)
    assert.match(script, /"\$\{du_paths\[@\]\}"; do/)
  }
  verifyTransport(source)
  assert.throws(() => verifyTransport(source.replace('diagnostic_args[@]', 'diagnostic_args[*]')), { code: 'ERR_ASSERTION' })
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flowcube-diagnostic-args-'))
  try {
    function validate(top, paths, app = '/opt/flowcube') {
      return spawnSync('bash', ['-c', validation.run], {
        encoding: 'utf8', timeout: 2000, env: { PATH: process.env.PATH, RUNNER_TEMP: dir, TOP_N: top, DU_PATHS: paths, APP_PATH: app },
      }).status
    }
    for (const top of ['1', '12', '200']) {
      assert.equal(validate(top, '/var/log   /srv/data-1'), 0)
      assert.deepEqual(fs.readFileSync(path.join(dir, 'diagnostic-arguments'), 'utf8').trimEnd().split('\n'), [top, '/opt/flowcube', '/var/log', '/srv/data-1'])
    }
    assert.equal(validate('12', ''), 0)
    assert.deepEqual(fs.readFileSync(path.join(dir, 'diagnostic-arguments'), 'utf8').trimEnd().split('\n'), ['12', '/opt/flowcube'])
    for (const top of ['0', '201', '04', '1.5', 'two', '']) assert.equal(validate(top, ''), 1)
    for (const paths of ['relative', '/var/../tmp', '/var/log\n/tmp', '/data/a:b']) assert.equal(validate('1', paths), 1)
    assert.equal(validate('1', '', 'relative'), 1)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('恢复发布附件仅向 main 的桌面发布环境授写权', () => {
  const wf = loadWorkflow('recover-release-asset.yml')
  function verify(job) {
    assert.equal(job.if, "github.ref == 'refs/heads/main'")
    assert.equal(job.environment, 'flowcube-release-desktop')
    assert.equal(job.permissions.contents, 'write')
    assert.equal(job.permissions.actions, 'read')
    assert.equal(job.steps.find(s => s.uses?.startsWith('actions/checkout@')).with['persist-credentials'], false)
  }
  verify(wf.jobs.recover)
  assert.notEqual(wf.permissions?.contents, 'write')
  for (const key of ['if', 'environment']) assert.throws(() => verify({ ...wf.jobs.recover, [key]: undefined }), { code: 'ERR_ASSERTION' })
})

test('后端镜像固定 root 入口脚本所有者及执行权限', () => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile.backend'), 'utf8').replace(/^\s*#.*$/gm, '')
  function verify(source) {
    const target = '/usr/local/bin/backend-entrypoint.sh'
    const instructions = source.split('\n').filter(line => line.includes(target))
    assert.deepEqual(instructions, [
      'COPY --chown=root:root --chmod=0755 docker/backend-entrypoint.sh ' + target,
      'ENTRYPOINT ["' + target + '"]',
    ])
  }
  verify(dockerfile)
  for (const [from, to] of [['root:root', 'node:node'], ['0755', '0775']]) {
    assert.throws(() => verify(dockerfile.replace(from, to)), { code: 'ERR_ASSERTION' })
  }
})

test('磁盘上的 tests/*.test.js 不可成为游离于 package.json 与 CI 之外的孤儿测试', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
  const workflowText = fs.readFileSync(path.join(root, '.github/workflows/test.yml'), 'utf8')
  const helperDir = path.join(root, 'tests/helpers')
  const scriptBlob = [
    ...Object.values(pkg.scripts || {}),
    workflowText,
    ...fs.readdirSync(path.join(root, 'scripts'))
      .filter(f => /\.(sh|js|cjs|mjs)$/.test(f))
      .map(f => fs.readFileSync(path.join(root, 'scripts', f), 'utf8')),
    ...(fs.existsSync(helperDir)
      ? fs.readdirSync(helperDir).filter(f => /\.(js|cjs|mjs)$/.test(f)).map(f => fs.readFileSync(path.join(helperDir, f), 'utf8'))
      : []),
  ].join('\n')

  function findOrphans(files, corpus) {
    return files.filter(f => !corpus.includes(`tests/${f}`) && !corpus.includes(f))
  }

  const diskTests = fs.readdirSync(path.join(root, 'tests'))
    .filter(f => /\.test\.js$/.test(f))
    .sort()
  assert.ok(diskTests.length > 50)
  const orphans = findOrphans(diskTests, scriptBlob)
  assert.deepEqual(orphans, [], `存在未接入任何脚本或 CI 的孤儿测试文件：${orphans.join(', ')}`)

  // 反向验证：引入一个未被引用的虚拟测试文件名时，守卫必须报错
  assert.deepEqual(findOrphans(['imaginary-orphan-guard.test.js'], scriptBlob), ['imaginary-orphan-guard.test.js'])
})

test('docker-compose.yml 所有服务均配置内存/PID 限额与 json-file 日志轮转', () => {
  const yaml = require(path.resolve(root, 'frontend/node_modules/js-yaml'))
  const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'))

  function verifyServices(services) {
    for (const [name, cfg] of Object.entries(services)) {
      assert.ok(cfg.mem_limit, `服务 ${name} 缺少 mem_limit（3.5GiB 无 Swap 主机防 OOM 杀 mysqld）`)
      assert.ok(cfg.pids_limit, `服务 ${name} 缺少 pids_limit`)
      assert.equal(cfg.logging?.driver, 'json-file', `服务 ${name} 必须配置 json-file 日志轮转`)
      assert.ok(cfg.logging?.options?.['max-size'], `服务 ${name} 缺少日志 max-size`)
      assert.ok(cfg.logging?.options?.['max-file'], `服务 ${name} 缺少日志 max-file`)
    }
  }

  verifyServices(compose.services)
  // 反向验证：去掉任一服务的 mem_limit 或 logging 必须失败
  const broken = structuredClone(compose.services)
  delete broken.loki.mem_limit
  assert.throws(() => verifyServices(broken))
})
