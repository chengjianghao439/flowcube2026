'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { spawn } = require('node:child_process')
const path = require('node:path')
const fs = require('node:fs')
const root = path.resolve(__dirname, '..')
// HashRouter 从共用路由注册装配别名。夹具按同一注册模拟兼容地址。
const router = fs.readFileSync(path.join(root, 'frontend/src/router/index.tsx'), 'utf8')
assert.match(router, /Object\.entries\(ROUTE_ALIASES\)/)
const routeDefinitions = fs.readFileSync(path.join(root, 'frontend/src/router/routeDefinitions.ts'), 'utf8')
const redirects = Object.fromEntries(routeDefinitions.split(/^  \{\s*$/m).flatMap(entry => {
  const aliases = /^    aliases:\s*\[([^\]]*)\]/m.exec(entry)
  if (!aliases) return []
  const route = /^    path:\s*'([^']+)'/m.exec(entry)
  assert.ok(route, '别名条目必须有标准路由')
  return [...aliases[1].matchAll(/'([^']+)'/g)].map(([, alias]) => [alias, route[1]])
}))
assert.equal(redirects['/reports/reconciliation'], '/reports/reconciliation/payable')
assert.equal(redirects['/payments'], '/payments/payable')

// PDA 页面标题**从真实页面读取**，避免夹具写死后与产品标题漂移：
// 2026-09-29 的发布尝试就是因为本夹具沿用旧名「塑料盒拆分」、而页面已改为「塑料盒作业」，
// 导致 fake 流程通过却在真实页面上 20s 超时。
// 动态读源后标题会**自动跟随源代码**；本夹具与 `scripts/smoke-pages.node.js` 因此**同源**，
// 二者共同的要求是：**真实页面必须呈现与该源一致的标题**（若服务端页面未随发布 SHA 更新，检查同样会失败）。
const pdaSplitTitle = (() => {
  const src = fs.readFileSync(path.join(root, 'frontend/src/pages/pda/split.tsx'), 'utf8')
  const m = /<PdaHeader\s+title="([^"]+)"/.exec(src) || /const LEGACY_PAGE_TITLE = '([^']+)'/.exec(src)
  assert.ok(m, '未能从 frontend/src/pages/pda/split.tsx 读到 PdaHeader.title')
  return m[1]
})()

// 合并页标签已取消，核对 MERGED_PAGE_GROUPS 保持为空，避免夹具与真实路由漂移。
const mergedSource = fs.readFileSync(path.join(root, 'frontend/src/router/mergedPageGroups.ts'), 'utf8')
assert.match(mergedSource, /export const MERGED_PAGE_GROUPS:\s*(?:readonly\s+)?MergedPageGroup\[\]\s*=\s*\[\]/, '合并页注册状态变化时须同步夹具读取器')
assert.equal(redirects['/reports/replenishment'], '/procurement')
const descriptions = {}
for (const [file, routes] of [
  ['reports/ReconciliationView.tsx', ['/reports/reconciliation/payable', '/reports/reconciliation/receivable']],
  ['payments/PaymentsView.tsx', ['/payments/payable', '/payments/receivable']],
]) {
  const source = fs.readFileSync(path.join(root, 'frontend/src/pages', file), 'utf8')
  const values = [...source.matchAll(/description: '([^']+)'/g)].map(match => match[1])
  assert.equal(values.length, routes.length)
  routes.forEach((route, index) => { descriptions[route] = values[index] })
}

// 真实 Chromium + 仅回环夹具；不使用开发/生产账号或数据库。
const titles = {
  '/dashboard': '仪表盘', '/reports/role-workbench': '待办中心', '/reports/reconciliation/payable': '月结供应商对账',
  '/reports/reconciliation/receivable': '月结客户对账', '/payments/payable': '现结供应商账款', '/payments/receivable': '现结客户账款',
  '/reports/profit-analysis': '利润 / 库存分析', '/procurement': '采购计划', '/reports/wave-performance': '批次效率',
  '/reports/warehouse-ops': '仓库运营看板', '/reports/pda-anomaly': 'PDA 异常分析', '/reports/inventory-aging': '存放时长与滞销',
  '/warehouses': '仓库管理', '/picking-waves': '批次拣货', '/inbound-tasks': '收货订单', '/inbound-tasks/new': '新建收货订单',
  '/inbound-tasks/1': '收货订单', '/pda/inbound': '收货订单', '/pda/picking': '拣货任务',
  '/pda/split': pdaSplitTitle, '/pda/transfer': '调拨执行', '/403': '无访问权限',
}

async function runFixture(script, scenario = 'success') {
  const seen = []
  const server = http.createServer(async (req, res) => {
    if (req.url === '/api/auth/login') {
      let body = ''; for await (const chunk of req) body += chunk
      const { username } = JSON.parse(body)
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ data: { token: 'fixture-token', user: { username } } }))
    }
    if (req.url.startsWith('/api/reports/reconciliation')) {
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ data: { list: [{ sourcePath: '/purchase/1', receiptPath: '/inbound-tasks/1' }] } }))
    }
    if (req.url.startsWith('/seen?')) {
      const route = new URL(req.url, 'http://fixture').searchParams.get('path')
      if (scenario === 'rejected-visit' && route === '/inbound-tasks') {
        res.writeHead(503)
        return res.end('unavailable')
      }
      seen.push(route)
      return res.end('ok')
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><body><script>
      const descriptions=${JSON.stringify(descriptions)};
      const titles=${JSON.stringify(titles)}, scenario=${JSON.stringify(scenario)}, redirects=${JSON.stringify(redirects)};
      const pda=location.hash.startsWith('#/pda');
      let generation=0;
      async function render(){
        const current=++generation;
        const auth=JSON.parse(sessionStorage.getItem('flowcube-auth-v3')||'null');
        const original=location.hash.slice(1), route=original.split(/[?#]/)[0];
        if(!auth){ document.body.innerText='登录'; return }
        if(route==='/login'&&scenario==='limited-login-403'&&auth.state.user.username==='fixture-limited'){location.hash='/403';return}
        if(route==='/login'||route==='/pda/login'){location.hash=pda?'/pda':'/dashboard';return}
        if(route.startsWith('/pda')!==pda){location.hash=pda?'/pda':'/dashboard';return}
        if(redirects[route]){location.hash=redirects[route]+original.slice(route.length);return}
        if(scenario==='blocked-reconciliation'&&route==='/purchase/1'){location.hash='/403';return}
        if((route==='/picking-waves'||route==='/inbound-tasks/new')&&auth.state.user.username==='fixture-limited'&&scenario!=='broken-permission'){location.hash='/403';return}
        // 页面一旦可见，验收脚本就可能切换标签或关闭浏览器。先等回环服务确认记录，
        // 让未完成的导航不能复用旧标题，也不让迟到的回执覆盖新页面。
        document.body.innerText='夹具访问未注册';
        const recorded=await fetch('/seen?path='+encodeURIComponent(route),{cache:'no-store'})
          .then(response=>response.ok,()=>false);
        if(current!==generation||location.hash.slice(1)!==original)return;
        if(!recorded){document.body.innerText='渲染错误：夹具访问记录失败';return}
        if(descriptions[route]){
          document.body.replaceChildren();
          const heading=document.createElement('h1');
          heading.textContent=titles[route];
          const description=document.createElement('p');
          description.textContent=scenario==='wrong-finance-component'?'错误的业务类型':descriptions[route];
          document.body.append(heading,description);
        }else{
          document.body.innerText=(scenario==='broken-pda'&&route==='/pda/split')?'错误的 PDA 页面':(scenario==='render-error'&&route==='/purchase/1')?'渲染错误':titles[route]||'夹具页面';
        }
      }
      window.addEventListener('hashchange',render);render();
    </script>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  let child
  try {
    const started = Date.now()
    child = spawn(process.execPath, ['scripts/' + script], { cwd: root, env: {
      ...process.env, PAGE_SMOKE_BASE_URL: `http://127.0.0.1:${server.address().port}`,
      SMOKE_USERNAME: 'fixture-main', SMOKE_PASSWORD: 'fixture-password',
      SMOKE_LIMITED_USERNAME: 'fixture-limited', SMOKE_LIMITED_PASSWORD: 'fixture-limited-password',
      ...(!process.env.BROWSER_SMOKE_BENCHMARK ? { PAGE_SMOKE_SETTLE_MS: '30', PAGE_SMOKE_INTERVAL_MS: '20', PAGE_SMOKE_TIMEOUT_MS: '700', PAGE_SMOKE_NAV_TIMEOUT_MS: '700' } : {}),
    }, stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''; child.stdout.on('data', c => { output += c }); child.stderr.on('data', c => { output += c })
    const timer = setTimeout(() => child.kill('SIGTERM'), 90000)
    const status = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }).finally(() => clearTimeout(timer))
    return { status, output, seen, elapsed: Date.now() - started }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await new Promise(resolve => server.close(resolve))
  }
}

test('真实浏览器完成 ERP、四个 PDA 页面、受限权限和授权对照', { timeout: 95000 }, async t => {
  const r = await runFixture('smoke-pages.node.js')
  assert.equal(r.status, 0, r.output)
  for (const route of Object.keys(titles)) assert.ok(r.seen.includes(route), `漏验收 ${route}`)
  t.diagnostic(`fixture elapsed ${r.elapsed} ms; distinct routes ${new Set(r.seen).size}`)
})
test('夹具拒绝末页访问记录时，页面验收不能提前成功', { timeout: 95000 }, async () => {
  const r = await runFixture('smoke-pages.node.js', 'rejected-visit')
  assert.equal(r.status, 1, r.output)
  assert.match(r.output, /等待超时.*受限账号可访问 \/inbound-tasks/)
  assert.ok(!r.seen.includes('/inbound-tasks'))
})
for (const scenario of ['broken-pda', 'broken-permission', 'render-error', 'wrong-finance-component', 'limited-login-403']) {
  test(`真实浏览器发现 ${scenario} 时必须失败并退出`, { timeout: 95000 }, async () => {
    const r = await runFixture('smoke-pages.node.js', scenario)
    assert.equal(r.status, 1, r.output)
    assert.match(r.output, /等待超时/)
    assert.doesNotMatch(r.output, /fixture-password|fixture-limited-password/)
  })
}
test('真实浏览器完成对账 source/receipt 跳转', { timeout: 95000 }, async t => {
  const r = await runFixture('smoke-reconciliation-jumps.node.js')
  assert.equal(r.status, 0, r.output)
  assert.ok(r.seen.includes('/purchase/1') && r.seen.includes('/inbound-tasks/1'))
  t.diagnostic(`fixture reconciliation elapsed ${r.elapsed} ms`)
})
test('对账目标被重定向到 403 时不得冒充回跳成功', { timeout: 95000 }, async () => {
  const r = await runFixture('smoke-reconciliation-jumps.node.js', 'blocked-reconciliation')
  assert.equal(r.status, 1, r.output)
})
