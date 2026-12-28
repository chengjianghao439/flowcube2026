'use strict'
require('./helpers/testEnvironment').configureTestEnvironment()
const assert = require('node:assert/strict')
const { prepareSmokeContext, login } = require('./helpers/smokeTestKit')
const { pool } = require('../backend/src/config/db')
const hr = require('../backend/src/modules/hr/hr.service')
const op = { userId: 1 }
let failures = 0
async function test(name, fn) { try { await fn(); console.log('[PASS]', name) } catch (e) { failures++; console.error('[FAIL]', name, e.message) } }
async function createTestCompany(code, name) {
  const [r] = await pool.query('INSERT INTO acct_companies (code, name, is_active) VALUES (?, ?, 1)', [code, name])
  return { id: r.insertId }
}
async function createTestFundAccount(companyId, code, name, openingBalance = 100000) {
  const [r] = await pool.query(
    'INSERT INTO finance_accounts (company_id, code, name, type, opening_balance, current_balance, is_active) VALUES (?, ?, ?, 1, ?, ?, 1)',
    [companyId, code, name, openingBalance, openingBalance],
  )
  return r.insertId
}
async function verifyRateRevision(ctx, token, companyId) {
  async function request(year, body, status, code) {
    const r = await fetch(`${ctx.baseUrl}/api/hr/social-rates${body ? '' : '?year=' + year}`, {
      method: body ? 'PUT' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'X-Company-Id': String(companyId), 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    })
    const result = await r.json()
    assert.equal(r.status, status)
    if (code) assert.equal(result.code, code)
    return result.data
  }
  const read = year => request(year, undefined, 200)
  const zero = { year: '2031', socialCompanyRate: 0, socialPersonalRate: 0, fundCompanyRate: 0, fundPersonalRate: 0, baseMin: 0, baseMax: 0 }
  const empty = await read(zero.year)
  assert.match(empty.revision, /^[0-9a-f]{64}$/)
  assert.equal(empty.companyId, companyId)
  assert.equal(empty.id, undefined)
  const next = { ...zero, year: '2032', socialCompanyRate: 0.1276, baseMax: 23456.78 }
  const save = (body, status = 200, code) => request(null, body, status, code)
  const conflict = 'HR_RATE_REVISION_CONFLICT'
  const legacy = 'HR_RATE_REVISION_REQUIRED'
  const create = { values: zero, expectedRevision: empty.revision }
  for (const bad of [{ values: zero }, { ...zero, ...create }, { ...zero, expectedRevision: empty.revision },
    { ...create, values: { ...zero, fundCompanyRate: 1.1 } }, { ...create, expectedRevision: null }]) {
    await save(bad, 400)
  }
  assert.deepEqual(await read(zero.year), empty)
  await save({ ...create, values: next }, 409, conflict)
  const initial = await save(create)
  assert.ok(initial.id > 0)
  assert.notEqual(initial.revision, empty.revision)
  await save(create, 409, conflict)
  await save(zero, 409, legacy)
  const first = await save(next)
  assert.deepEqual(await read(next.year), first)
  await save({ ...next, baseMax: 0 }, 409, legacy)
  assert.deepEqual(await read(next.year), first)
  const change = { expectedRevision: initial.revision, values: { ...zero, fundPersonalRate: 0.0789 } }
  const saved = await save(change)
  assert.equal(saved.fundPersonalRate, 0.0789)
  assert.notEqual(saved.revision, initial.revision)
  await save({ ...change, values: { ...zero, baseMin: 3200 } }, 409, conflict)
  assert.deepEqual(await read(zero.year), saved)
  const year = '2033'
  const original = await read(year)
  const big = { ...zero, year, baseMin: '70368744177664.01', baseMax: '99999999999999.99' }
  const draft = values => ({ expectedRevision: original.revision, values })
  for (const baseMin of ['-1.00', '0.011', '100000000000000.00', ' ', 'NaN']) {
    await save(draft({ ...big, baseMin }), 400)
  }
  await save(big, 400) // 旧页面只收数值，沿用原校验
  const created = await save(draft(big))
  assert.equal(created.baseMinText, big.baseMin)
  assert.equal(created.baseMaxText, big.baseMax)
  const updated = await save({ values: { ...big, fundCompanyRate: 0.1234 }, expectedRevision: created.revision })
  assert.equal(updated.fundCompanyRate, 0.1234)
  assert.deepEqual(updated, await read(year))
  const [[row]] = await pool.query('SELECT base_min,base_max FROM hr_social_rates WHERE company_id=? AND year=?', [companyId, year])
  assert.deepEqual([row.base_min, row.base_max], [big.baseMin, big.baseMax])
}

async function main() {
  const ctx = await prepareSmokeContext()
  const stamp = Date.now()
  const company = await createTestCompany(`PHR${stamp}`, '工资接口独立回归账套')
  const companyId = company.id
  const createdCompanies = [companyId]
  const createdAccountIds = []
  const employee = await hr.createEmployee({ name: '工资回归', empNo: `HR${stamp}` }, op, companyId)
  const payroll = await hr.createPayroll({ period: '202601' }, op, companyId)
  const [[line]] = await pool.query('SELECT id FROM hr_payroll_lines WHERE payroll_id=?', [payroll.id])
  try {
    await test('HTTP 明细读写验证鉴权权限、账套、zod 及路径 ID', async () => {
      const { token } = await login(ctx.http, 'smoke_admin', 'SmokeAdmin123!')
      const limited = await login(ctx.http, 'smoke_limited', 'SmokeLimited123!')
      async function request(method, suffix, body, access = token, cid = companyId, requestKey) {
        return fetch(`${ctx.baseUrl}/api/hr/payrolls/${suffix}`, { method, headers: { ...(access ? { Authorization: `Bearer ${access}` } : {}), 'X-Company-Id': String(cid), 'Content-Type': 'application/json', ...(requestKey ? { 'X-Request-Key': requestKey } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
      }
      assert.equal((await request('GET', payroll.id, undefined, '')).status, 401)
      assert.equal((await request('GET', payroll.id, undefined, limited.token)).status, 403)
      assert.equal((await request('GET', payroll.id, undefined, token, companyId + 1)).status, 404)
      assert.equal((await request('PATCH', `${payroll.id}/lines/${line.id}`, { gross: null })).status, 400)
      assert.equal((await request('GET', 'invalid')).status, 400)
      assert.equal((await request('GET', payroll.id)).status, 200)
      assert.equal((await request('PATCH', `${payroll.id}/lines/${line.id}`, { gross: 123 })).status, 400)
      assert.equal((await request('PATCH', `${payroll.id}/lines/${line.id}`, { gross: 123 }, token, companyId, 'k'.repeat(81))).status, 400)
      const httpPayroll = await hr.createPayroll({ period: '202605' }, op, companyId)
      const httpLine = (await hr.getPayroll(httpPayroll.id, companyId)).lines[0]
      const saved = await request('PATCH', `${httpPayroll.id}/lines/${httpLine.id}`, { gross: 123 }, token, companyId, `hr-http-${stamp}`)
      assert.equal(saved.status, 200); assert.equal((await saved.json()).data.gross, 123)
      await test('同账套费率区分空年和全零，阻止旧页覆盖、跨年和过时保存', () => verifyRateRevision(ctx, token, companyId))
    })
    await test('未录入工资不能核算，事务不生成个税或汇总', async () => {
      await assert.rejects(hr.calculatePayroll(payroll.id, op, companyId), /录入/)
      const [[p]] = await pool.query('SELECT status FROM hr_payrolls WHERE id=?', [payroll.id]); assert.equal(p.status, 1)
    })
    await test('明细读取及更新受账套保护，拒绝无效工资和越界行', async () => {
      assert.equal(typeof hr.getPayroll, 'function'); assert.equal(typeof hr.updatePayrollLine, 'function')
      await assert.rejects(hr.getPayroll(payroll.id, companyId + 1), e => e.statusCode === 404)
      await assert.rejects(hr.updatePayrollLine(payroll.id, line.id, { gross: 100 }, op, companyId + 1), e => e.statusCode === 404)
      for (const gross of [undefined, null, '', '100', -1, 0.001, Infinity, NaN]) await assert.rejects(hr.updatePayrollLine(payroll.id, line.id, { gross }, op, companyId), /工资/)
      await assert.rejects(hr.updatePayrollLine(payroll.id, line.id + 100000, { gross: 1 }, op, companyId), e => e.statusCode === 404)
    })
    const batchCompany = await createTestCompany(`PHB${stamp}`, '批量录入工资回归')
    const batchCid = batchCompany.id
    createdCompanies.push(batchCid)
    await hr.createEmployee({ name: '合成员工甲', empNo: `HA${stamp}`, hireDate: '2026-03-01' }, op, batchCid)
    await hr.createEmployee({ name: '合成员工乙', empNo: `HB${stamp}` }, op, batchCid)
    await test('员工入职业务日按北京时间回显，不提前至前月，空入职日保留', async () => {
      const { list } = await hr.listEmployees({ companyId: batchCid })
      assert.deepEqual(list.map(row => row.hireDate), ['2026-03-01', null])
    })
    await test('批量工资只接受本单不重复的明细，错误时整批保持原值，显式零和同值重试可保存', async () => {
      const cid = batchCid
      const current = await hr.createPayroll({ period: '202603' }, op, cid)
      const other = await hr.createPayroll({ period: '202604' }, op, cid)
      const [a, b] = (await hr.getPayroll(current.id, cid)).lines
      const another = (await hr.getPayroll(other.id, cid)).lines[0]
      const batch = rows => hr.batchUpdatePayrollLines(current.id, rows, op, cid)
      const gross = async () => (await hr.getPayroll(current.id, cid)).lines.map(row => row.gross)
      const valid = [{ lineId: b.id, gross: 0 }, { lineId: a.id, gross: 9600.25 }]
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await batch(valid), { payrollId: current.id, updated: 2 })
        assert.deepEqual(await gross(), [9600.25, 0])
      }
      for (const wrongId of [line.id, another.id, a.id + 1000000]) {
        await assert.rejects(batch([{ lineId: a.id, gross: 1 }, { lineId: wrongId, gross: 2 }]), e => e.statusCode === 404)
        assert.deepEqual(await gross(), [9600.25, 0])
      }
      await assert.rejects(batch([{ lineId: a.id, gross: 1 }, { lineId: a.id, gross: 2 }]), e => e.statusCode === 400)
      for (const amount of [null, '', false, '0', 0.001]) {
        await assert.rejects(batch([{ lineId: a.id, gross: amount }]), e => e.statusCode === 400)
      }
      assert.deepEqual(await gross(), [9600.25, 0])
      assert.equal((await hr.getPayroll(other.id, cid)).lines[0].gross, null)
      assert.equal((await hr.getPayroll(payroll.id, companyId)).lines[0].gross, null)
      await hr.calculatePayroll(current.id, op, cid)
      await assert.rejects(batch(valid), e => e.statusCode === 409)
    })
    await test('显式零工资可以录入及核算，重复绝对值写入不累加', async () => {
      await hr.updatePayrollLine(payroll.id, line.id, { gross: 0 }, op, companyId)
      await hr.updatePayrollLine(payroll.id, line.id, { gross: 0 }, op, companyId)
      const result = await hr.calculatePayroll(payroll.id, op, companyId); assert.equal(result.totalGross, 0)
      await assert.rejects(hr.updatePayrollLine(payroll.id, line.id, { gross: 1 }, op, companyId), /草稿/)
      assert.equal((await hr.getPayroll(payroll.id, companyId)).lines[0].grossEntered, true)
    })
    await test('非零工资正确核算且重复核算不重复个税记录', async () => {
      const second = await hr.createPayroll({ period: '202602' }, op, companyId)
      const detail = await hr.getPayroll(second.id, companyId)
      await hr.updatePayrollLine(second.id, detail.lines[0].id, { gross: 10000.25 }, op, companyId)
      const a = await hr.calculatePayroll(second.id, op, companyId), b = await hr.calculatePayroll(second.id, op, companyId)
      assert.equal(a.totalGross, 10000.25); assert.deepEqual(a, b); assert.ok(a.totalNet > 0 && a.totalNet <= a.totalGross)
      const [[count]] = await pool.query('SELECT COUNT(*) AS n FROM hr_tax_accumulated WHERE company_id=? AND employee_id=? AND month=2', [companyId, employee.id]); assert.equal(count.n, 1)
    })
    await test('真实账套非零社保核算发放与资金流水一致且禁止重复发放', async () => {
      const realCompany = await createTestCompany(`HR${stamp}`, '工资发放回归')
      const cid = realCompany.id
      createdCompanies.push(cid)
      const accountId = await createTestFundAccount(cid, `FA${stamp}`, '工资发放测试户', 100000)
      createdAccountIds.push(accountId)
      await hr.createEmployee({ name: '发放员工', empNo: `PAY${stamp}` }, op, cid)
      await pool.query('INSERT INTO hr_social_rates(company_id,year,base_min,social_company_rate,social_personal_rate) VALUES(?,2026,5000,0.2,0.1)', [cid])
      const pay = await hr.createPayroll({ period: '202609' }, op, cid)
      const first = (await hr.getPayroll(pay.id, cid)).lines[0]
      await hr.updatePayrollLine(pay.id, first.id, { gross: 10000 }, op, cid)
      const calculated = await hr.calculatePayroll(pay.id, op, cid)
      await hr.payPayroll(pay.id, { paidDate: '2026-09-05', accountId }, op, cid)
      const [txns] = await pool.query('SELECT direction, amount, biz_type, biz_id FROM finance_account_transactions WHERE account_id=? AND biz_type=8 AND biz_id=?', [accountId, pay.id])
      assert.equal(txns.length, 1)
      assert.equal(Number(txns[0].direction), 2)
      assert.equal(Number(txns[0].amount), calculated.totalNet)
      await assert.rejects(hr.payPayroll(pay.id, { paidDate: '2026-09-05', accountId }, op, cid), /已发放/)
      const [after] = await pool.query('SELECT direction, amount, biz_type, biz_id FROM finance_account_transactions WHERE account_id=? AND biz_type=8 AND biz_id=?', [accountId, pay.id])
      assert.deepEqual(after, txns)
      const low = await hr.createPayroll({ period: '202610' }, op, cid)
      const lowLine = (await hr.getPayroll(low.id, cid)).lines[0]
      await hr.updatePayrollLine(low.id, lowLine.id, { gross: 100 }, op, cid)
      await assert.rejects(hr.calculatePayroll(low.id, op, cid), /扣款.*应发/)
      assert.equal((await hr.getPayroll(low.id, cid)).status, 1)
    })
    await test('旧请求重放返回原回执且不覆盖较新的工资录入', async () => {
      const retry = await hr.createPayroll({ period: '202604' }, op, companyId)
      const detail = await hr.getPayroll(retry.id, companyId)
      const lineId = detail.lines[0].id
      const first = await hr.updatePayrollLine(retry.id, lineId, { gross: 100 }, op, companyId, `hr-first-${stamp}`)
      await hr.updatePayrollLine(retry.id, lineId, { gross: 200 }, op, companyId, `hr-second-${stamp}`)
      assert.deepEqual(await hr.updatePayrollLine(retry.id, lineId, { gross: 100 }, op, companyId, `hr-first-${stamp}`), first)
      assert.equal((await hr.getPayroll(retry.id, companyId)).lines[0].gross, 200)
    })
    await test('并发核算与工资录入按单头锁串行，核算后不接受迟到编辑', async () => {
      const concurrent = await hr.createPayroll({ period: '202603' }, op, companyId)
      const detail = await hr.getPayroll(concurrent.id, companyId)
      await hr.updatePayrollLine(concurrent.id, detail.lines[0].id, { gross: 6000 }, op, companyId)
      const get = pool.getConnection.bind(pool)
      let release, locked
      const pause = new Promise(r => { release = r }), ready = new Promise(r => { locked = r })
      let first = true
      pool.getConnection = async () => {
        const conn = await get()
        if (first) {
          first = false
          const query = conn.query.bind(conn)
          conn.query = async (...args) => {
            const result = await query(...args)
            if (/SELECT \* FROM hr_payrolls.*FOR UPDATE/.test(String(args[0]))) { locked(); await pause }
            return result
          }
        }
        return conn
      }
      const calculating = hr.calculatePayroll(concurrent.id, op, companyId)
      let editing
      try {
        await Promise.race([ready, new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error('lock timing timeout')), 5000); timer.unref() })])
        editing = hr.updatePayrollLine(concurrent.id, detail.lines[0].id, { gross: 9000 }, op, companyId).then(() => null, e => e)
      } finally { release(); pool.getConnection = get }
      assert.equal((await calculating).totalGross, 6000)
      assert.equal((await editing).statusCode, 409)
      assert.equal((await hr.getPayroll(concurrent.id, companyId)).lines[0].gross, 6000)
    })
    await test('未知工资状态不可进入核算', async () => {
      await pool.query('UPDATE hr_payrolls SET status=4 WHERE id=?', [payroll.id])
      await assert.rejects(hr.calculatePayroll(payroll.id, op, companyId), /状态/)
    })
    await test('旧版默认零核算单不得直接发放', async () => {
      const zeroAcctId = await createTestFundAccount(companyId, `FAZ${stamp}`, '零核算测试户', 10000)
      createdAccountIds.push(zeroAcctId)
      await pool.query('UPDATE hr_payroll_lines SET detail_json=NULL WHERE payroll_id=?', [payroll.id])
      await pool.query('UPDATE hr_payrolls SET status=2 WHERE id=?', [payroll.id])
      await assert.rejects(hr.payPayroll(payroll.id, { accountId: zeroAcctId }, op, companyId), /录入/)
    })
  } finally {
    if (createdAccountIds.length) {
      await pool.query('DELETE FROM finance_account_transactions WHERE account_id IN (?)', [createdAccountIds])
      await pool.query('DELETE FROM finance_accounts WHERE id IN (?)', [createdAccountIds])
    }
    await pool.query('DELETE l FROM hr_payroll_lines l JOIN hr_payrolls p ON p.id=l.payroll_id WHERE p.company_id=?', [companyId])
    await pool.query('DELETE FROM operation_requests WHERE action LIKE ?', [`hr.line.${companyId}.%`])
    await pool.query('DELETE FROM hr_payrolls WHERE company_id=?', [companyId])
    await pool.query('DELETE FROM hr_tax_accumulated WHERE company_id=?', [companyId])
    await pool.query('DELETE FROM hr_employees WHERE company_id=?', [companyId])
    for (const cid of createdCompanies) {
      await pool.query('DELETE l FROM hr_payroll_lines l JOIN hr_payrolls p ON p.id=l.payroll_id WHERE p.company_id=?', [cid])
      for (const table of ['hr_payrolls', 'hr_tax_accumulated', 'hr_employees', 'hr_social_rates']) await pool.query(`DELETE FROM ${table} WHERE company_id=?`, [cid])
      await pool.query('DELETE FROM acct_companies WHERE id=?', [cid])
    }
    await ctx.close()
    await pool.end()
  }
  if (failures) process.exitCode = 1
}
main().then(() => process.exit(process.exitCode || 0)).catch(e => { console.error(e.message); process.exit(1) })
