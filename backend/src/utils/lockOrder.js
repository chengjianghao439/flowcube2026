'use strict'

/**
 * 事务行锁加锁顺序守卫（将文档约定落为可执行断言，避免交叉加锁死锁）。
 * 每个连接通过 WeakMap 记录本事务内各领域已获取的最高锁层级，连接释放/事务结束自动重置，无内存泄漏。
 */

const AppError = require('./AppError')

const LOCK_HIERARCHIES = Object.freeze({
  // 销售占库/改单/容器拆分：先客户 → 商品策略 → 库存维度 → 具体容器
  inventory: Object.freeze(['customer', 'product_policy', 'stock_dimension', 'container']),
  // 包裹作废与出库作业：先 warehouse_tasks → packages
  package_void: Object.freeze(['warehouse_task', 'package']),
  // 小满会话与提案并发：先 ai_sessions → ai_action_proposals
  ai_session: Object.freeze(['ai_session', 'ai_action_proposal']),
  // 财务资金结算：先资金账户 → 对账单 → 应收应付账款
  finance_settlement: Object.freeze(['finance_account', 'statement', 'payment_record']),
})

const connLockState = new WeakMap()

function getDomainMap(conn) {
  if (!conn || typeof conn !== 'object') {
    throw new AppError('锁顺序守卫需要有效的数据库连接对象', 500, 'LOCK_ORDER_INVALID_CONN')
  }
  let map = connLockState.get(conn)
  if (!map) {
    map = new Map()
    connLockState.set(conn, map)
  }
  return map
}

function recordLockAcquisition(conn, domain, level) {
  const hierarchy = LOCK_HIERARCHIES[domain]
  if (!hierarchy) {
    throw new AppError(`未知锁序域：${domain}`, 500, 'LOCK_ORDER_UNKNOWN_DOMAIN')
  }
  const rank = hierarchy.indexOf(level)
  if (rank < 0) {
    throw new AppError(`锁序域 ${domain} 不包含层级 ${level}`, 500, 'LOCK_ORDER_UNKNOWN_LEVEL')
  }
  const state = getDomainMap(conn)
  const prev = state.get(domain)
  if (prev && rank < prev.rank) {
    throw new AppError(
      `违反锁顺序（${domain}）：已在「${prev.level}」之后尝试反向获取「${level}」（允许顺序：${hierarchy.join(' -> ')}）`,
      500,
      'LOCK_ORDER_VIOLATION',
    )
  }
  if (!prev || rank > prev.rank) {
    state.set(domain, { rank, level })
  }
  return { domain, level, rank }
}

function resetLockOrder(conn) {
  if (conn && typeof conn === 'object') {
    connLockState.delete(conn)
  }
}

/**
 * 按声明层级顺序执行一组加锁步骤，自动按域层级排序并逐个登记断言。
 */
async function lockInOrder(conn, domain, steps = []) {
  const hierarchy = LOCK_HIERARCHIES[domain]
  if (!hierarchy) {
    throw new AppError(`未知锁序域：${domain}`, 500, 'LOCK_ORDER_UNKNOWN_DOMAIN')
  }
  const ordered = [...steps].sort((a, b) => {
    const ra = hierarchy.indexOf(a.level)
    const rb = hierarchy.indexOf(b.level)
    if (ra < 0 || rb < 0) {
      throw new AppError(`锁序域 ${domain} 包含未知层级`, 500, 'LOCK_ORDER_UNKNOWN_LEVEL')
    }
    return ra - rb
  })
  const results = []
  for (const step of ordered) {
    recordLockAcquisition(conn, domain, step.level)
    results.push(await step.acquire(conn))
  }
  return results
}

module.exports = {
  LOCK_HIERARCHIES,
  recordLockAcquisition,
  resetLockOrder,
  lockInOrder,
}
