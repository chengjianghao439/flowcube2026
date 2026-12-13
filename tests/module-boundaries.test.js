'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const path = require('node:path')
const { ts, parse, visit, callName, literals } = require('./helpers/contractSource')
const { loader } = require('./helpers/offlineModuleLoader')

const modules = path.resolve(__dirname, '../backend/src/modules')
const sale = path.join(modules, 'sale')
const service = path.join(sale, 'sale.service.js')
const entry = path.join(sale, 'sale.picking-sync.js')
const syncName = 'syncPickingByWarehouseTaskWithinTransaction'
const db = require.resolve('../backend/src/config/db')
const load = loader(new Map([[db, { pool: {} }]]))
const read = file => readFileSync(file, 'utf8')

// 遍历函数体内的延迟加载。按 Node 实际解析路径比较，忽略注释、字符串里的代码示例。
function inspect(file, source) {
  const tree = parse(source, file)
  assert.equal(tree.parseDiagnostics.length, 0, file + ' 解析失败')
  const imports = [], calls = []
  visit(tree, node => {
    if (!ts.isCallExpression(node)) return
    calls.push(node)
    const arg = node.arguments[0]
    if (!ts.isIdentifier(node.expression) || node.expression.text !== 'require' ||
        !arg || !ts.isStringLiteralLike(arg) || !arg.text.startsWith('.')) return
    imports.push({ target: require.resolve(path.resolve(path.dirname(file), arg.text)), arg })
  })
  return { imports, calls }
}

function checkCaller(file, source) {
  const { imports, calls } = inspect(file, source)
  const saleImports = imports.filter(({ target }) => target.startsWith(sale + path.sep))
  assert.deepEqual(saleImports.map(({ target }) => target), [entry], '仓储只通过拣货回写入口依赖销售')
  const sync = calls.filter(node => callName(node) === syncName)
  assert.equal(sync.length, 1)
  assert.ok(ts.isAwaitExpression(sync[0].parent), '必须等待回写完成才能提交仓储事务')
  assert.deepEqual(sync[0].arguments.slice(0, 2).map(arg => arg.getText()), ['conn', 'lockedSaleId'])
  return saleImports[0].arg
}

for (const action of ['pick', 'sort']) {
  test(`仓储 ${action} 只调用拣货回写入口，恢复函数内旧依赖必须失败`, () => {
    const file = path.join(modules, 'warehouse-tasks', `warehouse-tasks.${action}.js`)
    const source = read(file)
    const arg = checkCaller(file, source)
    const reverted = source.slice(0, arg.getStart()) + "'../sale/./sale.service.js'" + source.slice(arg.end)
    assert.throws(() => checkCaller(file, reverted), /仓储只通过拣货回写入口/)
  })
}

const forbiddenImports = new Set([service, db, require.resolve('../backend/src/utils/tx')])
const transactionMethods = new Set([
  'getConnection', 'createConnection', 'createPool', 'beginTransaction', 'commit', 'rollback', 'release',
  'withTransaction', 'withIdempotentTransaction', 'commitFulfillment',
])

// 同时检查入口的本地依赖，防止通过格式化或事件模块间接引回完整销售服务或连接池。
function checkTransaction(file, source, seen = new Set()) {
  seen.add(file)
  const { imports, calls } = inspect(file, source)
  for (const node of calls) {
    const method = callName(node) ?? node.expression.argumentExpression?.text
    assert.ok(!transactionMethods.has(method), `${file} 不得自行管理事务 ${method}`)
    if (method === 'query' || method === 'execute') {
      assert.equal(node.expression.expression?.getText(), 'conn', '只能使用传入的连接')
      const sql = node.arguments[0] && literals(node.arguments[0])
      assert.doesNotMatch(sql || '', /^\s*(?:BEGIN|START\s+TRANSACTION|COMMIT|ROLLBACK)\b/i, '禁止事务控制 SQL')
    }
  }
  for (const { target } of imports) {
    assert.ok(!forbiddenImports.has(target), `${file} 禁止引入 ${target}`)
    if (!seen.has(target)) checkTransaction(target, read(target), seen)
  }
}

test('拣货回写复用外层连接，禁止借连接、控制事务或回引销售服务', () => {
  const { imports } = inspect(service, read(service))
  assert.ok(imports.some(({ target }) => target === entry), '销售服务应复用独立回写入口')
  const source = read(entry)
  checkTransaction(entry, source)
  assert.equal(load(service)[syncName], load(entry)[syncName], '销售服务兼容导出同一函数')
  const fn = parse(source, entry).statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === syncName)
  const start = fn.body.statements[0].getStart()
  const inject = statement => () => checkTransaction(entry, source.slice(0, start) + statement + '\n' + source.slice(start))
  for (const expression of ['pool.getConnection()', 'conn.beginTransaction()', 'conn.commit()', "conn['rollback']()",
    'conn.release()', 'withTransaction(async () => {})']) {
    assert.throws(inject('await ' + expression), /不得自行管理事务/)
  }
  assert.throws(inject("await pool.query('SELECT 1')"), /只能使用传入的连接/)
  assert.throws(inject("await conn.query('COMMIT')"), /禁止事务控制 SQL/)
  for (const dependency of ['./sale.service', '../../config/db', '../../utils/tx']) {
    assert.throws(inject(`require('${dependency}')`), /禁止引入/)
  }
})

function picking(status, { conflict = false, eventError } = {}) {
  const statements = []
  const conn = {
    async query(sql, params) {
      statements.push(sql.trim().split(/\s+/)[0])
      if (sql.startsWith('SELECT')) {
        assert.match(sql, /FROM sale_orders WHERE id = \? AND deleted_at IS NULL FOR UPDATE/)
        assert.deepEqual(params, [7])
        return [[{ id: 7, order_no: 'SO7', status, task_id: 5, task_no: 'WT5' }]]
      }
      if (sql.startsWith('UPDATE')) {
        assert.match(sql, /UPDATE sale_orders\s+SET status = \?, task_id = \?, task_no = \?\s+WHERE id = \? AND status IN \(\?,\?\)/)
        assert.deepEqual(params, [3, 8, 'WT8', 7, 2, 6])
        return [{ affectedRows: conflict ? 0 : 1 }]
      }
      assert.match(sql, /^INSERT INTO sale_order_events /)
      assert.deepEqual(params, [7, 'warehouse_ready_to_sort', '拣货完成', '销售单 SO7 已进入待分拣阶段',
        JSON.stringify({ taskId: 8, taskNo: 'WT8' }), null, null])
      if (eventError) throw eventError
      return [{ insertId: 1 }]
    },
  }
  return { statements, run: () => load(service)[syncName](conn, 7, { taskId: '8', taskNo: 'WT8' }) }
}

test('占库或部分占库只推进一次，已拣货保留原任务且不再写事件', async () => {
  for (const status of [2, 6, 3]) {
    const { statements, run } = picking(status)
    const order = await run()
    assert.deepEqual(statements, status === 3 ? ['SELECT'] : ['SELECT', 'UPDATE', 'INSERT'])
    assert.deepEqual([order.id, order.orderNo, order.status, order.statusName], [7, 'SO7', 3, '拣货中'])
    assert.deepEqual([order.taskId, order.taskNo], status === 3 ? [5, 'WT5'] : [8, 'WT8'])
  }
})

test('非法状态和并发冲突不写销售事件，写事件失败原样交给外层回滚', async () => {
  const cancelled = picking(5)
  await assert.rejects(cancelled.run(), { statusCode: 400 })
  assert.deepEqual(cancelled.statements, ['SELECT'])
  const conflict = picking(2, { conflict: true })
  await assert.rejects(conflict.run(), { statusCode: 409 })
  assert.deepEqual(conflict.statements, ['SELECT', 'UPDATE'])
  const eventError = new Error('写事件失败')
  const failed = picking(6, { eventError })
  await assert.rejects(failed.run(), error => error === eventError)
  assert.deepEqual(failed.statements, ['SELECT', 'UPDATE', 'INSERT'])
})
