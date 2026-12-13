# 极序 Flow 离线打印改派实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标**　同仓同用途下，前 50 个批次因区域不符暂时不能改派时，第 51 个符合条件的批次能在下一次扫描获得处理机会。

**架构**　调整候选批次的遍历顺序与单批失败处理。每次清扫最多复核 50 个批次，先记下本周期的任务 ID 上界，按批次最小 ID 向后遍历，末尾回到队首。游标只记录扫描位置，归属和领取状态仍由 MySQL 事务裁决。

**技术栈**　Node.js 22、CommonJS、mysql2、MySQL、Node Test。无需新增依赖、迁移、定时器或客户端弹窗。

---

[返回架构总计划](2026-12-12-architecture-upgrade.md) · 工作包 A · 本地实施与专项验证完成，现场出纸待验

## 2026-12-12 本地实施记录

后续[统一验收](2026-12-12-architecture-upgrade.md#本地结论)已用两套模拟桌面核对同账号、同名设备和区域分配，又用两个账号从不同入口同时申请同一张收货标签。两份回执共用一个任务。真实打印机的出纸数量与断线处置仍需按下方「现场交付」核对。

在 `codex/fix-pda-device-warehouse` 接续共用 PDA、分区打印和桌面优化的未提交工作。起点和当时核对的远端 `main` 均为 `46a04fd807c8ff8ee578c8cbcd265de66995a59a`。由同一工作区串行整合，保留原有差异。以下代码示例是原设计，实际实现以 [改派事务](../../../backend/src/modules/print-jobs/print-jobs.dispatch.js)、[轮转器](../../../backend/src/modules/print-jobs/reroute-pager.js)、[目标绑定复核](../../../backend/src/modules/print-jobs/print-dispatch.js) 和 [分区集成测试](../../../tests/print-areas.smoke.test.js) 为准。

- 使用 Node 22.23.2、专属回环 MySQL 8.0.46 和空库 `flowcube_arch1212_test`。按 CI 合成夹具迁移至 346，确认起始队列为空，关闭自动清扫，不连接外部打印机。
- 原实现通过既有用例。队首 49 批受阻时两张标签一起改派，50、51、100 批受阻时目标轮均只改派 0 行。修复后分别在第 1、2、2、3 轮转移两行。把 SQL 断点强制设为零会再次触发第 51 批失败。
- 双连接实测补充了原设计。旧改派先锁任务主键，领取先锁打印机状态索引，改派先取得任务锁时出现 `ER_LOCK_DEADLOCK`。现在两条路径先锁原电脑，再锁任务。改派复用 `withTransaction`，校验原机与电脑归属、全批状态和来源，最终更新再次检查有效期。两种并发顺序均只有一次有效领取。
- 同批混合区域、异仓同名设备、手动保留、单行无批号、无区域、原机恢复、部分领取和失联用例通过。选机后注入单行过期，旧更新未拒绝，补条件后该批全部回滚，下一批独立提交。绕过行数校验或放宽全批状态复核会使测试失败。
- 另一连接在候选读取后调用 `setUses` 把备用机从东区改为西区，初次实测仍有 1 行错误改派。改派在写入前用 `FOR SHARE NOWAIT` 只复核选中的绑定、打印机和电脑。目标改变、离线或正被写锁占用则暂留原机。配置保存的空闲检查在小表上有时会等候测试暂停的任务锁，固定回归因此由第二个连接直接更改测试绑定的区域，再另测目标设备被锁及释放。强制关闭目标复核时两项测试均失败。移除原机心跳复核时，候选选出后原机恢复的用例失败。
- 原 `tests/runtime-shutdown.test.js` 只等待三个清扫分支，改动前断言预期 3 次查询、实际 4 次。现在分别阻塞读取上界及候选页，确认停机等候改派完成。既有 CI 已执行 `test:print`、`smoke:print-queue` 和 `test:round2-runtime`，在根脚本扩展单测列表。

### 合成队列对照

每批一行，末批可改派。持续入队组以 101 批开始，后三轮每轮增加 5 个不匹配批次，第二轮前让队首重新可匹配。表中为一次本地对照中每次调用的毫秒数，不包含清扫间隔。

| 初始批数 | 原实现耗时 | 新实现耗时 | 实际改派 |
|---|---|---|---|
| 50 | 96 | 101 | 均在首轮改派 |
| 51 | 65、64 | 75、3 | 旧版两轮未命中，新版第二轮改派 |
| 101 | 65、65、66 | 80、77、4 | 旧版三轮未命中，新版第三轮改派 |
| 持续入队 | 63、59、62、55 | 70、70、3、71 | 旧版只改派队首，新版第三轮改派原末批，第四轮改派恢复的队首 |

本次两版 `EXPLAIN` 都使用 `idx_status_created` 访问任务表，分组仍有临时表和排序。另一次空库小样本中两版也都出现过全表扫描。限制 50 批约束每轮开事务的数量，不能限制数据库为分组而检查的行数。两版改派路径独占连接峰值都为 1，结束时均归还。满页新周期多借 1 次连接读取上界。本地耗时只反映本次数据和运行环境。

进程重启会从头复核。默认一分钟一次、30 分钟过期时，约 1,500 个持续受阻批次就可能用完等待窗口。新批次可能还需等当前周期结束。实际积压量、重启频率与现场出纸待验证，未据此修改时限或索引。

### 验收范围

本地执行 `npm run test:print`、`test:print-entry`、`test:print-barcode-void`、`test:label`、`test:wave-and-route-guards`、`test:inventory-lock-order`、`test:sql-identifier`、`test:agents-md-guard`、`test:round2-runtime`、`test:prelaunch-runtime`，隔离库执行 `smoke:print-queue`、`smoke:print-jobs-warehouse-scope`、`smoke:print-barcode-void`、`smoke:print-barcode-void-receipt`、`test:print-purge` 和 `smoke:label-render-degrade`。队列 14 项、分区 12 项通过，分区专项另外连续通过三次。后端 lint、差异检查及上述命令退出码均为 0。现场两台 Windows 电脑、断网与实际纸张数量未验，发布前全量回归待执行。本批未提交、未推送、未部署。

收尾核实改派夹具和待打印、打印中任务均为零。实际数据目录位于独立命名卷 `fc-arch-1212-gungu-data`。本轮容器 `fc-arch-1212-gungu` 正常停止，保留数据卷，Colima 的 `flowcube` 实例已恢复为停止状态。

---

## 原计划与约束

改动前的 `rerouteWaitingJobs()` 先找同仓同用途有在线替代机的候选，按批次最小 ID 从头取 50 批，再调用 `resolvePrinterForJob` 核对区域。区域覆盖在第二步才判断。先前离线模拟中，前面 49 批不匹配时，后面可改派的一批首轮转走。前面 50 批不匹配时，连续三轮均未轮到第 51 批。模拟没有执行 MySQL，需在隔离库复现。

**建议首版只解决能否轮到的问题。** 不改变打印优先级、按区匹配、同批集中出纸、同机新增设备、普通未绑定电脑静默、期初缺口提示、超时后人工核纸等规则。跳过一个不匹配批次后本周期不再检查，下一周期重新按当前配置选机。不新增逐批延时字段或常驻内存名单。

| 路径 | 计划操作 |
|---|---|
| `tests/print-areas.smoke.test.js` | 在现有分区用例结束前追加隔离库回归，复用自清理夹具 |
| `backend/src/modules/print-jobs/print-jobs.dispatch.js` | 抽出候选查询、单批事务，将现有无参函数接到轮转器，仍返回改派任务行数 |
| `backend/src/modules/print-jobs/reroute-pager.js` | 新增无数据库依赖的分页状态，负责本周期上界、断点与重入 |
| `tests/print-reroute-pager.test.js` | 新增分页边界、连续入队、报错和重入测试 |
| `package.json`、`.github/workflows/test.yml` | 将新增单测纳入现有 `test:print`，确认 CI 执行该命令和 `smoke:print-queue`，已有入口不重复添加 |
| `docs/print-deploy-ops.md`、`docs/verification-commands.md` | 记录调度边界、计数含义与验证方法。新增约束时在 `AGENTS.md` 第 0.2 节留测试指针 |

实施期间因并发复现扩展了 `backend/src/modules/print-jobs/print-dispatch.js` 的改派复核和 `tests/runtime-shutdown.test.js` 的排空验证。只读核对 `print-jobs.status.js`、`print-jobs.label-command.js`、`backend/src/modules/printer-bindings/coverage.js` 和 `backend/src/database/344_warehouse_print_areas.sql`。不要改已执行迁移。

### 任务 1　建立会失败的隔离库回归

- [x] **先检查运行环境。** 按总计划核对基线、测试库归属、正向迁移和清理边界。此函数会扫描整张打印任务表，只使用本任务独占且没有其他候选的空测试库，关闭该实例的自动打印清扫，不接任何真实打印消费者。

```bash
if [ -f "$HOME/.config/flowcube/dev-env.sh" ]; then source "$HOME/.config/flowcube/dev-env.sh"; fi
node -e "require('./tests/helpers/testEnvironment').validateTestEnvironment()"
node --test tests/print-areas.smoke.test.js
```

预期现有用例先通过。若库中有无关候选或后台进程，换用专属隔离实例，不能清空别人的队列。

- [x] **追加 50 加 1 边界。** 在现有测试最后的 `assert.deepEqual(await claim(b.identity), [])` 后、测试闭包结束前加入下例。该位置原机 second 覆盖全部，替代机 first 仅覆盖东区，原货架已移至西区。重新明确两台电脑心跳，构造 50 个不匹配的西区批次及最后一个可匹配的东区批次。一个批次一行，沿用测试原有仓库范围清理。

```js
const eastRack = await racks.create({ warehouseId, code: 'Y', areaId: east.id }, scope)
const batch = randomUUID()
const waiting = Array.from({ length: 51 }, (_, index) => [
  second.id, warehouseId, jobType, 'binding', 'warehouse_rack',
  index === 50 ? eastRack.id : rack.id,
  index === 50 ? batch : randomUUID(), '改派测试', 'zpl', '^XA^XZ', 0,
])
await pool.query(
  'INSERT INTO print_jobs (printer_id,warehouse_id,job_type,dispatch_reason,ref_type,ref_id,dispatch_batch,title,content_type,content,status) VALUES ?',
  [waiting],
)
const markOnline = () => pool.query(
  'UPDATE print_clients SET last_seen=IF(client_id=?,NOW(),DATE_SUB(NOW(),INTERVAL 2 MINUTE)) WHERE client_id IN (?)',
  [clients[0], clients],
)
const assignedTo = async () => {
  const [[row]] = await pool.query('SELECT printer_id FROM print_jobs WHERE dispatch_batch=?', [batch])
  return Number(row.printer_id)
}
await markOnline()
await dispatch.rerouteWaitingJobs()
assert.equal(await assignedTo(), Number(second.id))
await markOnline()
await dispatch.rerouteWaitingJobs()
assert.equal(await assignedTo(), Number(first.id))
const [[remaining]] = await pool.query(
  'SELECT COUNT(*) AS n FROM print_jobs WHERE warehouse_id=? AND status=0 AND printer_id=? AND ref_type=? AND ref_id=?',
  [warehouseId, second.id, 'warehouse_rack', rack.id],
)
assert.equal(Number(remaining.n), 50)
```

- [x] **执行反向验证。** 再运行 `node --test tests/print-areas.smoke.test.js`。预期旧调度器第二轮仍指向 second，失败点为东区归属断言。若失败在建数、权限或心跳步骤，先修正夹具，不算问题已复现。

### 任务 2　先验证扫描策略

- [x] **新增下列单测。** 每轮多读一个候选用于判定是否还有下一页，额外候选不加锁、不执行。单批测试使用内存数据，不加载连接池。

```js
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createReroutePager } = require('../backend/src/modules/print-jobs/reroute-pager')

function scenario(count, visit) {
  const rows = Array.from({ length: count }, (_, i) => ({ id: String(i + 1) }))
  const seen = []
  const tick = createReroutePager({
    upper: async () => rows.at(-1)?.id || '0',
    page: async (after, ceiling) => rows
      .filter(r => BigInt(r.id) > BigInt(after) && BigInt(r.id) <= BigInt(ceiling))
      .slice(0, 51),
    visit: async row => {
      seen.push(row.id)
      return visit ? visit(row) : 0
    },
  })
  return { rows, seen, tick }
}

for (const blocked of [49, 50, 51, 100]) {
  test('前面受阻批数 ' + blocked, async () => {
    const target = String(blocked + 1)
    const s = scenario(blocked + 1, row => row.id === target ? 2 : 0)
    for (let i = 0; i < Math.floor(blocked / 50); i++) assert.equal(await s.tick(), 0)
    assert.equal(await s.tick(), 2)
    assert.equal(s.seen.at(-1), target)
    assert.equal(new Set(s.seen).size, blocked + 1)
  })
}

test('空队列、恰好一页、追加任务与尾页回绕', async () => {
  const s = scenario(0)
  assert.equal(await s.tick(), 0)
  for (let i = 1; i <= 50; i++) s.rows.push({ id: String(i) })
  await s.tick()
  assert.equal(s.seen.length, 50)
  s.rows.push({ id: '51' })
  await s.tick()
  assert.equal(s.seen[50], '1')
  s.rows.push({ id: '52' })
  await s.tick()
  assert.equal(s.seen.at(-1), '51')
  await s.tick()
  assert.equal(s.seen[101], '1')
})

test('同一时刻的重入只执行一次，单批失败不阻塞后续页面', async () => {
  const s = scenario(51, row => {
    if (row.id === '1') throw new Error('模拟单批失败')
    return 0
  })
  const results = await Promise.allSettled([s.tick(), s.tick()])
  assert.equal(results.filter(r => r.status === 'rejected').length, 2)
  assert.equal(s.seen.length, 50)
  await s.tick()
  assert.equal(s.seen.at(-1), '51')
  await assert.rejects(s.tick(), /改派批次处理失败/)
  assert.equal(s.seen.filter(id => id === '1').length, 2)
})
```

- [x] **运行** `node --test tests/print-reroute-pager.test.js`。首次应因模块缺失失败。新增模块后再故意把 `after` 固定为零，确认第 51 批用例失败，恢复正确实现。不能只以模块缺失作为反向证据。

### 任务 3　新增轮转器并连接数据库查询

- [x] **新增 `reroute-pager.js`。** 单进程中并发触发共享正在执行的扫描。页查询失败不推进。单批处理异常先交给其事务收尾，其他候选仍能获得机会。每次处理结束上报本页错误，不直接重跑失败批次。

```js
'use strict'
const PAGE_SIZE = 50
function createReroutePager({ upper, page, visit }) {
  let after = '0'
  let ceiling = null
  let active = null
  async function run() {
    if (ceiling === null) ceiling = await upper()
    const candidates = await page(after, ceiling)
    const rows = candidates.slice(0, PAGE_SIZE)
    const errors = []
    let moved = 0
    for (const row of rows) {
      try { moved += await visit(row) }
      catch (error) { errors.push(error) }
    }
    if (candidates.length > PAGE_SIZE) after = String(rows.at(-1).id)
    else { after = '0'; ceiling = null }
    if (errors.length) throw new AggregateError(errors, '改派批次处理失败')
    return moved
  }
  return function tick() {
    if (!active) active = run().finally(() => { active = null })
    return active
  }
}
module.exports = { createReroutePager, PAGE_SIZE }
```

- [x] **替换候选读取。** 在 `print-jobs.dispatch.js` 内保留原始仓库、用途、心跳、过期和未领取条件。按分组后的最小 ID 过滤，禁止把游标直接放在原始行的 WHERE 中截断批次。BIGINT 游标用十进制字符串传递，排序使用数值表达式。以下查询仅读取候选，不改变任何任务。

```js
const { createReroutePager, PAGE_SIZE } = require('./reroute-pager')

async function upperJobId() {
  const [[row]] = await pool.query('SELECT CAST(COALESCE(MAX(id),0) AS CHAR) AS ceiling FROM print_jobs')
  return row.ceiling
}

async function waitingPage(after, ceiling) {
  const [rows] = await pool.query(
    `SELECT j.dispatch_batch, CAST(MIN(j.id) AS CHAR) AS id
     FROM print_jobs j
     LEFT JOIN printers p ON p.id=j.printer_id
     LEFT JOIN print_clients pc ON pc.client_id=p.client_id
     WHERE j.status=0 AND j.claimed_client_id IS NULL AND j.dispatched_at IS NULL
       AND j.dispatch_reason IN ('binding','load_balance')
       AND (j.expires_at IS NULL OR j.expires_at>NOW())
       AND (p.status<>1 OR pc.last_seen IS NULL OR pc.revoked_at IS NOT NULL
            OR pc.last_seen<DATE_SUB(NOW(),INTERVAL 30 SECOND))
       AND EXISTS (
         SELECT 1 FROM printer_bindings b JOIN printers alt ON alt.id=b.printer_id AND alt.status=1
         JOIN print_clients other ON other.client_id=alt.client_id AND other.revoked_at IS NULL
         WHERE b.warehouse_id=j.warehouse_id AND b.print_type=j.job_type AND alt.id<>j.printer_id
           AND other.last_seen>=DATE_SUB(NOW(),INTERVAL 30 SECOND)
       )
     GROUP BY j.dispatch_batch,IF(j.dispatch_batch IS NULL,j.id,0)
     HAVING MIN(j.id)>CAST(? AS UNSIGNED) AND MIN(j.id)<=CAST(? AS UNSIGNED)
     ORDER BY MIN(j.id) LIMIT ?`,
    [after, ceiling, PAGE_SIZE + 1],
  )
  return rows
}
```

- [x] **复用单批事务。** 将原 `rerouteWaitingJobs` 的循环体提取为 `rerouteOne`，下面保留最初设计供对照。实现另外处理了原电脑锁顺序、目标配置锁和更新前过期复查。保留原行锁和 `resolvePrinterForJob` 惰性依赖。改派更新的影响行数必须等于整批行数，否则抛错回滚。沿用原无参导出、调用和定时器。

```js
async function rerouteOne(item) {
  const { resolvePrinterForJob } = require('./print-dispatch')
  const conn = await pool.getConnection()
  let moved = 0
  try {
    await conn.beginTransaction()
    const [rows] = await conn.query(
      `SELECT id,printer_id,warehouse_id,job_type,ref_type,ref_id,status,dispatched_at,claimed_client_id,
              expires_at<=NOW() AS expired
       FROM print_jobs WHERE ${item.dispatch_batch ? 'dispatch_batch=?' : 'id=? AND dispatch_batch IS NULL'}
       ORDER BY id FOR UPDATE`, [item.dispatch_batch || item.id])
    const first = rows[0]
    if (first && rows.every(r => r.status === 0 && !r.expired && !r.dispatched_at && !r.claimed_client_id
      && r.printer_id === first.printer_id && r.warehouse_id === first.warehouse_id && r.job_type === first.job_type)) {
      const [[live]] = await conn.query(
        `SELECT p.id FROM printers p JOIN print_clients pc ON pc.client_id=p.client_id
         WHERE p.id=? AND p.status=1 AND pc.revoked_at IS NULL AND pc.last_seen>=DATE_SUB(NOW(),INTERVAL 30 SECOND)`,
        [first.printer_id])
      if (!live) {
        const target = await resolvePrinterForJob({ conn, warehouseId: first.warehouse_id,
          jobType: first.job_type, contentType: 'zpl', sources: rows, onlineOnly: true })
        if (target.printerId && target.printerId !== first.printer_id) {
          const [change] = await conn.query(
            'UPDATE print_jobs SET printer_id=? WHERE id IN (?) AND status=0 AND claimed_client_id IS NULL AND dispatched_at IS NULL',
            [target.printerId, rows.map(r => r.id)])
          if (change.affectedRows !== rows.length) throw new Error('改派批次状态已变化')
          moved = change.affectedRows
        }
      }
    }
    await conn.commit()
    return moved
  } catch (error) {
    await conn.rollback()
    throw error
  } finally {
    conn.release()
  }
}

const rerouteWaitingJobs = createReroutePager({
  upper: upperJobId, page: waitingPage, visit: rerouteOne,
})
```

- [x] **验证新实现。** `node --test tests/print-reroute-pager.test.js` 和独立库 `node --test tests/print-areas.smoke.test.js` 均应通过。外部调用只触发既有清扫器，不增加抢任务、心跳或客户端重发路径。若单批失败，已提交的其他批次不回滚、不手工回放。失败批次下一周期重新查询状态。

### 任务 4　验证业务边界与成本

- [x] **多行整批。** 把东区最后一批扩为两个相同 `dispatch_batch` 的任务，确认第二轮同时转至 first。以不同区域构造只有部分可覆盖的批次，确认两个任务均不动。再将其中一条置为已领取，整批仍不能改派。保留原用例中领取后离线和回执丢失的断言。
- [x] **并发。** 在独立库以两个数据库连接分别执行领取和改派，依次覆盖领取先得锁、改派先得锁。断言同一任务最多出现于一次有效领取，已经领取的任务不被重置。另测手动保留、无区域来源、单任务无批号、已过期、原机恢复、跨仓同名设备。
- [x] **调度容量。** 取 50、51、101、持续新增四组队列，对比新旧候选查询的 `EXPLAIN`、每轮耗时和连接占用。固定 N 个合格候选且状态不变时，一个稳定扫描周期最多需 `ceil(N / 50)` 次调用，首次读取为空也要能结束。上界之外的新批次以及游标前恢复资格的旧批次从下一周期重新参与。若测得等待可能超过任务有效期，单独评估扫描间隔和索引，不直接在线改参。
- [x] **进程重启。** 模拟中途重启，游标归零，允许重新检查未领取任务，不允许已出纸任务再发。首版仅保证连续运行进程的轮转，频繁重启可能重复扫前页。若监控证明这是实际瓶颈，持久化游标进入工作包 H，首版不做数据库迁移。
- [x] **统一回归。** 把新增测试追加到 `package.json` 的 `test:print` 现有 Node Test 文件列表。核对 `.github/workflows/test.yml` 执行 `npm run test:print` 和 `npm run smoke:print-queue`。发版前补 `npm run test:print-entry`、`npm run smoke:print-jobs-warehouse-scope`、`npm run smoke:print-barcode-void` 与 `npm run smoke:print-barcode-void-receipt`。
- [ ] **现场交付。** 只核对本表所列改动，单独记录首次失败、修复后结果、数据库与实机验证范围。现场用两台电脑、同仓同用途、互补区域与全覆盖备用机验证，记录打印任务号与实际纸张数量。出现重复出纸、跨仓改派、批次拆分或无界扫描即停止交付。开发中仅撤回本工作包差异，保留任务记录及回执，不清库、不批量补打。正式发布失败按现行预案停止，未经授权不回滚、不重启。
