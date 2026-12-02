#!/usr/bin/env node
'use strict'

const REQUIRED_WORKFLOWS = ['test.yml', 'security-scan.yml']

function assessRuns(runs, sha, { branch = 'main', events = ['push', 'workflow_dispatch'], runId } = {}) {
  if (!Array.isArray(runs)) throw new Error('GitHub 检查结果格式无效')
  const run = runs.filter(r => r.head_sha === sha && r.head_branch === branch && events.includes(r.event) &&
      (runId === undefined || String(r.id) === String(runId)))
    .sort((a, b) => b.id - a.id || (b.run_attempt || 1) - (a.run_attempt || 1))[0]
  if (!run || run.status !== 'completed') return { state: 'pending', run }
  return { state: run.conclusion === 'success' ? 'success' : 'failed', run }
}

async function waitForChecks({ repository, sha, token, apiUrl = 'https://api.github.com', requiredWorkflows = REQUIRED_WORKFLOWS,
  branch = 'main', events = ['push', 'workflow_dispatch'], dispatchRunIds = {},
  // PDA 等待含上传、迁移及页面验收的整个浏览器部署；普通 Tests/Security 门禁仍只等 25 分钟。
  timeoutMs = (requiredWorkflows.includes('deploy-browser.yml') ? 225 : 25) * 60 * 1000, intervalMs = 15000,
  fetchImpl = fetch, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), log = console.log,
  // 「这个提交根本没有对应工作流运行」与「运行还在跑」是两回事：
  // 2026-09-18 发 v0.9.20 时，PDA 补跑差点被触发在只改了测试/文档的提交上——该提交带
  // [skip ci] 不会产生任何部署运行，按原逻辑会白等 30 分钟才超时。缺运行的等待上限
  // 远小于总超时，并且给出可操作的提示（用手动补跑并指定已部署的提交）。
  missingRunTimeoutMs = 5 * 60 * 1000 }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '') || !/^[a-f0-9]{40}$/i.test(sha || '') || !token) throw new Error('缺少合法仓库、提交 SHA 或 GitHub token')
  for (const [workflow, id] of Object.entries(dispatchRunIds)) {
    if (!requiredWorkflows.includes(workflow) || !/^[1-9]\d*$/.test(id || '')) throw new Error('发布工作流运行编号无效')
  }
  const deadline = now() + timeoutMs
  const missingSince = new Map()
  async function fetchJsonWithRetry(url, workflow) {
    // 只重试读取 GitHub 状态的网络故障及暂时 HTTP 错误，不重试检查失败或鉴权错误。
    let response
    for (let attempt = 0; attempt < 3; attempt++) {
      const remaining = deadline - now()
      if (remaining <= 0) throw new Error(`等待同一提交检查超时：${sha}`)
      try {
        response = await fetchImpl(url, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10' }, signal: AbortSignal.timeout(Math.min(20000, remaining)) })
      } catch {
        // 网络异常可能包含请求地址或凭据，不能将原始异常写入发布日志。
        response = null
      }
      if (response?.ok) break
      if (response && ![429, 502, 503, 504].includes(response.status)) {
        throw new Error(`${workflow} 检查查询失败：HTTP ${response.status}`)
      }
      if (now() >= deadline) throw new Error(`等待同一提交检查超时：${sha}`)
      if (attempt === 2) throw new Error(`${workflow} 检查查询暂时失败，重试耗尽`)
      log(`${workflow} 检查查询暂时失败，准备第 ${attempt + 2}/3 次尝试`)
      await sleep(Math.min(1000 * (attempt + 1), Math.max(0, deadline - now())))
    }
    return response.json()
  }
  while (true) {
    const states = await Promise.all(requiredWorkflows.map(async workflow => {
      const url = new URL(`/repos/${repository}/actions/workflows/${workflow}/runs`, apiUrl)
      url.searchParams.set('head_sha', sha)
      url.searchParams.set('per_page', '100')
      const data = await fetchJsonWithRetry(url, workflow)
      const runId = dispatchRunIds[workflow]
      const expectedEvents = runId ? ['workflow_dispatch'] : events
      let state = assessRuns(data.workflow_runs, sha, { branch, events: expectedEvents, runId })
      // GitHub Actions 的 ?head_sha= 检索索引偶发延迟数十分钟返回空数组，而主库最近运行与按 runId 直查已实时落库。
      // 二次轮询仍未从索引查到时回退主库列表或精确 runId 直查，继续由 assessRuns 严格核验 sha/branch/event/runId。
      if (!state.run && missingSince.has(workflow)) {
        if (runId) {
          const runUrl = new URL(`/repos/${repository}/actions/runs/${runId}`, apiUrl)
          const single = await fetchJsonWithRetry(runUrl, workflow)
          const matchedPath = single && typeof single === 'object' && (!single.path || single.path === `.github/workflows/${workflow}`)
          state = assessRuns(matchedPath ? [single] : [], sha, { branch, events: expectedEvents, runId })
        } else {
          const listUrl = new URL(`/repos/${repository}/actions/workflows/${workflow}/runs`, apiUrl)
          listUrl.searchParams.set('per_page', '100')
          const listData = await fetchJsonWithRetry(listUrl, workflow)
          state = assessRuns(listData.workflow_runs, sha, { branch, events: expectedEvents, runId })
        }
      }
      if (state.state === 'failed') throw new Error(`${workflow} 在 ${sha} 的检查未通过：${state.run.conclusion}`)
      return { workflow, ...state }
    }))
    if (states.every(s => s.state === 'success')) {
      log(`同一提交 ${sha} 的必要工作流均已成功：${requiredWorkflows.join(', ')}`)
      return states
    }
    const missing = states.filter(s => !s.run)
    if (missing.length) {
      missing.forEach(s => { if (!missingSince.has(s.workflow)) missingSince.set(s.workflow, now()) })
      const expired = missing.find(s => now() - missingSince.get(s.workflow) >= missingRunTimeoutMs)
      if (expired) {
        throw new Error(
          `提交 ${sha} 上找不到 ${expired.workflow} 的运行${dispatchRunIds[expired.workflow] ? ' #' + dispatchRunIds[expired.workflow] : ''}。`
          + '请先核对本提交的检查和正式部署触发记录；PDA 补发时请在 checkout_ref 填写实际部署的完整提交。',
        )
      }
    } else {
      missingSince.clear()
    }
    if (now() >= deadline) throw new Error(`等待同一提交检查超时：${sha}`)
    log(`等待检查：${states.filter(s => s.state === 'pending').map(s => s.workflow).join(', ')}`)
    await sleep(Math.min(intervalMs, Math.max(0, deadline - now())))
  }
}

if (require.main === module) {
  if (process.env.GITHUB_REF !== 'refs/heads/main' && !/^refs\/tags\/v\d+\.\d+\.\d+$/.test(process.env.GITHUB_REF || '')) {
    console.error('::error::仅允许部署 main 分支的提交')
    process.exitCode = 1
  } else {
    waitForChecks({ repository: process.env.GITHUB_REPOSITORY, sha: process.env.GITHUB_SHA, token: process.env.GITHUB_TOKEN, apiUrl: process.env.GITHUB_API_URL,
      dispatchRunIds: process.env.BROWSER_RELEASE_RUN_ID ? { 'deploy-browser.yml': process.env.BROWSER_RELEASE_RUN_ID } : {},
      requiredWorkflows: process.env.REQUIRE_BROWSER_DEPLOY === '1' ? [...REQUIRED_WORKFLOWS, 'deploy-browser.yml'] : REQUIRED_WORKFLOWS })
      .catch(error => { console.error(`::error::${error.message}`); process.exitCode = 1 })
  }
}

module.exports = { assessRuns, waitForChecks }
