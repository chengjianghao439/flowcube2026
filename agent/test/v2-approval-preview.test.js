import test from 'node:test';
import assert from 'node:assert/strict';
import { registry } from '../src/tools.js';
import { createMemorySessionStore } from '../src/store.js';
import { approveProposal, createR2Proposal, recoverProposal } from '../src/policy.js';
import { computePreflightHash } from '../src/guards.js';
import { sanitizeProposalWithLiveAccess } from '../src/access.js';
import { collectToolExecutionAuthMeta, evaluateToolActionAuthorization } from '../src/tools/action-permissions.js';

const actor = {
  id: 42, warehouseIds: [1, 2], isSuper: false,
  permissions: ['assistant.use', 'sale.order.create', 'sale.order.view', 'warehouse.view', 'customer.view', 'product.view', 'carrier.view'],
};
const seller = { ...actor, permissions: actor.permissions.filter(p => p !== 'carrier.view') };
const sale = registry.get('sale.create_draft');
const order = {
  customerId: 3, warehouseId: 1, remark: '分箱发货',
  items: [{ productId: 4, qty: 3, unitPrice: 20.8125, remark: '先验收' }],
};
const carrier = { id: 91, code: 'CY091', name: '合成速运' };
const namesake = { ...carrier, code: 'CY092', id: 92 };
const warehouses = [{ id: 1, name: '东仓' }, { id: 2, name: '西仓' }];
const product = { id: 4, name: '合页', code: 'H4', unit: '付' };

function fixture() {
  return {
    carriers: [carrier], reads: [], checks: [], writes: [],
    async get(path) {
      this.reads.push(path);
      if (path === '/api/carriers/active') {
        if (this.carriers instanceof Error) throw this.carriers;
        return this.carriers;
      }
      if (path.startsWith('/api/warehouses/')) return warehouses;
      if (path === '/api/customers/3') return { id: 3, name: '合成客户' };
      if (path === '/api/suppliers/5') return { id: 5, name: '合成供货商' };
      if (path === '/api/products/4') return product;
      if (path === '/api/finance/expense-categories') return [{ id: 6, name: '运费', isActive: true }];
      if (path === '/api/sale/7') return { id: 7, orderNo: 'SL7', warehouseId: 1, status: 1 };
      if (path === '/api/sale/7/reserve-preview') return {
        reserveFingerprint: 'fixture',
        items: [{ itemId: 8, productId: 4, productCode: 'H4', productName: '合页', unit: '付',
          currentWarehouseId: 1, remainToReserve: 3, warehouses: [{ warehouseId: 1, available: 5 }] }],
      };
      if (path.startsWith('/api/returns/sale/source-order?')) return this.source;
      throw new Error('未约定的读取 ' + path);
    },
    async post(path, body, options) {
      if (path === '/api/assistant/order-check') {
        this.checks.push(body);
        return { alerts: [] };
      }
      this.writes.push({ path, body, key: options.requestKey });
      return { id: 7, orderNo: 'SL7' };
    },
  };
}

// 客户端只展示 summaryFields 及 columns 声明的单元格，不能仅检查隐藏的 rows 或导出模型。
function summary(preview, label) {
  return preview.summaryFields.find(f => f.label === label)?.value;
}

function cell(preview, key) {
  assert.ok(preview.table.columns.some(c => c.key === key), '确认卡缺少列 ' + key);
  return preview.table.rows[0][key];
}

test('销售、采购、调拨确认卡能核对编码和实际备注，采购补充到货日期', async () => {
  const client = fixture();
  for (const [name, args] of [
    ['sale.create_draft', order],
    ['purchase.create_draft', { supplierId: 5, warehouseId: 1, items: order.items, expectedDate: '2027-01-12', remark: '分箱到货' }],
    ['transfer.create_draft', { fromWarehouseId: 1, toWarehouseId: 2, items: [{ productId: 4, quantity: 3 }], remark: '上午调拨' }],
  ]) {
    const { preview, payload } = await registry.get(name).preflight(client, args, actor);
    assert.equal(summary(preview, '备注'), args.remark);
    assert.equal(cell(preview, 'productCode'), payload.items[0].productCode);
    if (args.items[0].remark) assert.equal(cell(preview, 'remark'), args.items[0].remark);
    if (args.expectedDate) assert.equal(summary(preview, '预计到货日期'), args.expectedDate);
  }
});

test('费用确认显示实际会保存的备注，保持原有截取规则', async () => {
  const args = { remark: '甲'.repeat(300) + '乙', items: [{ categoryId: 6, amount: 2.57 }] };
  const { preview, payload } = await registry.get('expense.create_draft').preflight(fixture(), args, actor);
  assert.equal(payload.remark.length, 300);
  assert.equal(summary(preview, '备注'), payload.remark);
});

test('普通及成套退货可核对原销售行、批次组件、单位与备注，保留金额提示', async () => {
  const client = fixture();
  for (const kit of [false, true]) {
    const line = { sourceItemId: 8, productId: 4, quantity: 2, ...(kit ? { dispatchComponentId: 9, commercialComponentId: 10 } : {}) };
    client.source = {
      id: 7, orderNo: 'SL7', warehouseId: 1, customerId: 3,
      ...(kit ? { commercialModel: 'kit-v1', commercialRevision: 2 } : { moneyModel: 'ordinary-net-v1' }),
      items: [{ ...line, productCode: 'H4', productName: '合页', unit: '付', warehouseId: 1, remainingQty: 3, unitPrice: 4 }],
    };
    const args = { saleOrderId: 7, warehouseId: 1, items: [line], remark: '单独质检' };
    const { preview, payload } = await registry.get('returns.sale_create_draft').preflight(client, args, actor);
    assert.equal(summary(preview, '备注'), args.remark);
    for (const key of ['sourceItemId', 'productCode', 'unit', ...(kit ? ['dispatchComponentId', 'commercialComponentId'] : [])]) {
      assert.equal(cell(preview, key), payload.items[0][key]);
    }
    assert.equal(cell(preview, 'lineAmountYuan'), kit ? '保存后估算' : '提交后核定');
  }
});

test('自动与指定行占库均列出销售明细编号、商品编码和单位，保持试占指纹及原数量', async () => {
  for (const items of [undefined, [{ id: 8, warehouseId: 1, qty: 2 }]]) {
    const { preview, payload } = await registry.get('sale.reserve').preflight(fixture(), { saleOrderId: 7, items }, actor);
    assert.equal(cell(preview, 'itemId'), payload.items[0].id);
    assert.equal(cell(preview, 'productCode'), 'H4');
    assert.equal(cell(preview, 'unit'), '付');
    assert.equal(payload.items[0].qty, items ? 2 : 3);
    assert.equal(payload.expectedReserveFingerprint, 'fixture');
  }
});

test('无承运商的销售无需读承运商列表，可选字段不占用空白行', async () => {
  const client = fixture();
  const { preview, payload } = await sale.preflight(client, {
    ...order, remark: undefined, items: [{ ...order.items[0], remark: undefined }],
  }, seller);
  assert.ok(!client.reads.includes('/api/carriers/active'));
  assert.ok(!('carrier' in payload) && !('carrierId' in payload));
  assert.equal(summary(preview, '承运商'), undefined);
  assert.equal(summary(preview, '备注'), undefined);
  assert.ok(!preview.table.columns.some(c => c.key === 'remark'));
});

test('全名唯一或明确选择编号后按有效档案核对名称与编号，同名仍按编号区分', async () => {
  assert.equal(sale.parameters.properties.carrierId?.type, 'integer');
  for (const selection of [{ carrierName: carrier.name }, { carrierId: 91 }, { carrierId: 92, carrierName: carrier.name }]) {
    const client = fixture();
    if (selection.carrierId) client.carriers.push(namesake);
    const { preview, payload } = await sale.preflight(client, { ...order, ...selection }, actor);
    assert.equal(payload.carrierId, selection.carrierId ?? 91);
    assert.equal(payload.carrier, carrier.name);
    assert.ok(summary(preview, '承运商').includes(carrier.name));
    assert.ok(summary(preview, '承运商').includes(String(payload.carrierId)));
    assert.equal(client.checks[0].carrier, carrier.name);
  }
});

test('不猜测承运商，不用名称覆盖冲突编号，不从无权或不完整的列表选取', async () => {
  for (const [carriers, selection, user = actor] of [
    [[carrier, namesake], { carrierName: carrier.name }],
    [[carrier], { carrierName: '合成' }],
    [[carrier], { carrierId: 91, carrierName: '其他' }],
    [[carrier], { carrierId: 92, carrierName: carrier.name }],
    [[carrier], { carrierId: 0, carrierName: carrier.name }],
    [[carrier], { carrierId: '91' }],
    [[{ ...carrier, isActive: false }], { carrierName: carrier.name }],
    [[{ ...carrier, isActive: 0 }], { carrierId: carrier.id }],
    [[carrier], { carrierName: carrier.name }, seller],
    [[carrier], { carrierId: 91 }, seller],
    [{ list: [carrier], total: 2 }, { carrierName: carrier.name }],
    [[carrier, { id: 92 }], { carrierName: carrier.name }],
    [[carrier, { ...carrier, name: '重复编号' }], { carrierId: 91 }],
    [new Error('模拟不可用'), { carrierName: carrier.name }],
    [Object.assign(new Error('模拟权限变化'), { status: 403 }), { carrierId: carrier.id }],
    [[], { carrierId: 91 }],
  ]) {
    const client = fixture();
    client.carriers = carriers;
    await assert.rejects(() => sale.preflight(client, { ...order, ...selection }, user), /承运商.*编号/);
    if (user === seller) assert.ok(!client.reads.includes('/api/carriers/active'));
    assert.deepEqual(client.checks, []);
    assert.deepEqual(client.writes, []);
  }
});

test('核对承运商时用户取消或会话过期，保留中断原因，未创建草稿', async () => {
  for (const cause of [{ name: 'AbortError' }, { status: 401 }]) {
    const client = fixture();
    client.carriers = Object.assign(new Error('模拟中断'), cause);
    await assert.rejects(() => sale.preflight(client, { ...order, carrierId: carrier.id }, actor), err => err === client.carriers);
    assert.deepEqual(client.writes, []);
  }
});

async function pending(client, args, old = false) {
  const store = createMemorySessionStore();
  const { id: sessionId } = await store.createSession({ userId: actor.id });
  const ctx = { client, store, actor, sessionId, registry };
  let proposal;
  if (old) {
    // 旧版只绑定待写入内容和总额，卡片上看不到备注与商品编码。
    const { payload, preview, warehouseIdsSnapshot } = await sale.preflight(client, args, actor);
    preview.summaryFields = preview.summaryFields.filter(f => f.label !== '备注');
    preview.table.columns = preview.table.columns.filter(c => !['remark', 'productCode'].includes(c.key));
    proposal = await store.createProposal({
      sessionId, userId: actor.id, args, toolName: sale.name, preview, warehouseIdsSnapshot,
      preflightHash: computePreflightHash({ payload, totalCents: preview.totalCents }),
      expiresAt: new Date(Date.now() + 300000),
    });
  } else {
    proposal = await createR2Proposal({ ...ctx, tool: sale, args });
  }
  return {
    proposal,
    confirm: (revision, user = actor) => approveProposal({ ...ctx, actor: user, proposalId: proposal.id, revision }),
    recover: (user = actor) => recoverProposal({ ...ctx, actor: user, proposalId: proposal.id }),
  };
}

test('旧卡缺少备注或同名档案编号变更均须重新确认，旧版本不执行，原键回放不重写', async () => {
  for (const old of [true, false]) {
    const client = fixture();
    const { proposal, confirm } = await pending(client, old ? order : { ...order, carrierName: carrier.name }, old);
    client.carriers = [namesake];
    const refreshed = await confirm(1);
    assert.equal(refreshed.status, 'refreshed');
    assert.equal(refreshed.proposal.revision, 2);
    assert.equal(refreshed.proposal.requestKey, proposal.requestKey);
    assert.equal(summary(refreshed.proposal.preview, '备注'), order.remark);
    const notice = refreshed.proposal.preview.alerts.at(-1);
    assert.match(notice.title + notice.detail, old ? /补充核对信息/ : /承运商.*变化/);
    if (!old) assert.match(summary(refreshed.proposal.preview, '承运商'), /92/);
    await assert.rejects(() => confirm(1), { code: 'PREVIEW_REVISION_CONFLICT' });
    assert.equal(client.writes.length, 0);
    assert.equal((await confirm(2)).proposal.verification.verified, true);
    client.carriers = new Error('档案暂不可用');
    assert.equal((await confirm(2)).alreadyDone, true);
    assert.equal(client.writes.length, 1);
    assert.equal(client.writes[0].key, proposal.requestKey);
    assert.equal(client.writes[0].body.carrierId, old ? undefined : 92);
  }
});

async function refreshNotice(name, args, { legacy, unknown, expired, price, available, oldCarrierName } = {}) {
  const client = fixture();
  const current = { price: 20.8125, available: 5 };
  const get = client.get.bind(client);
  client.get = async path => {
    if (path.startsWith('/api/price-lists/customer-price?')) return { salePrice: current.price };
    const data = await get(path);
    if (path === '/api/sale/7/reserve-preview') data.items[0].warehouses[0].available = current.available;
    return data;
  };
  const user = { ...actor, permissions: [...actor.permissions, 'purchase.order.create', 'purchase.order.view',
    'supplier.view', 'sale.order.reserve', 'transfer.order.create', 'transfer.order.view', 'finance.expense.create', 'finance.expense.view'] };
  const store = createMemorySessionStore();
  const { id: sessionId } = await store.createSession({ userId: user.id });
  const before = await registry.get(name).preflight(client, args, user);
  const { payload, preview, warehouseIdsSnapshot } = before;
  let preflightHash = before.preflightHash;
  if (legacy) {
    preview.summaryFields = preview.summaryFields.filter(f => !['备注', '预计到货日期'].includes(f.label));
    if (oldCarrierName) preview.summaryFields.find(f => f.label === '承运商').value = oldCarrierName;
    preview.table.columns = preview.table.columns.filter(c => !['remark', 'productCode'].includes(c.key));
    preflightHash = computePreflightHash(['sale.create_draft', 'purchase.create_draft'].includes(name)
      ? { payload, totalCents: preview.totalCents } : payload);
  }
  if (unknown) preflightHash = computePreflightHash({ previousFormat: true });
  const original = await store.createProposal({
    userId: user.id, sessionId, toolName: name, args, preview, warehouseIdsSnapshot, preflightHash,
    expiresAt: new Date(Date.now() + (expired ? -300000 : 300000)),
  });
  current.price = price ?? current.price;
  current.available = available ?? current.available;
  const result = await approveProposal({ store, actor: user, client, registry, proposalId: original.id, revision: 1 });
  assert.equal(result.status, 'refreshed');
  assert.equal(result.proposal.revision, 2);
  assert.equal(result.proposal.status, 'pending_confirm');
  assert.equal(result.proposal.requestKey, original.requestKey);
  assert.deepEqual(client.writes, []);
  const notice = result.proposal.preview.alerts.at(-1);
  assert.match(notice.detail, /再次确认/);
  return notice;
}

test('同一写入内容补全旧核对字段，不能误报价格库存变化', async () => {
  for (const [name, args] of [
    ['sale.create_draft', order],
    ['purchase.create_draft', { supplierId: 5, warehouseId: 1, items: order.items, expectedDate: '2027-01-12' }],
    ['transfer.create_draft', { fromWarehouseId: 1, toWarehouseId: 2, items: [{ productId: 4, quantity: 3 }], remark: '上午调拨' }],
    ['expense.create_draft', { remark: '合成费用', items: [{ categoryId: 6, amount: 2.57, happenedAt: '2026-12-01' }] }],
  ]) {
    const notice = await refreshNotice(name, args, { legacy: true });
    assert.match(notice.title, /预览.*补充核对信息/);
    assert.doesNotMatch(notice.title + notice.detail, /变动|变化|过期/);
    assert.equal(notice.kind, 'preview_refresh');
  }
});

test('旧卡只显示承运商名称，写入编号相同，补充编号不等于更换承运商', async () => {
  const args = { ...order, carrierId: carrier.id };
  const notice = await refreshNotice('sale.create_draft', args, { legacy: true, oldCarrierName: carrier.name });
  assert.match(notice.title, /补充核对信息/);
  assert.doesNotMatch(notice.title + notice.detail, /变化/);
});

test('真实单价或可用量变化须提醒，旧版和同时过期均不得掩盖价格变化', async () => {
  const quoted = { ...order, items: [{ productId: 4, qty: 3 }] };
  for (const options of [{}, { legacy: true }, { expired: true, legacy: true }]) {
    // 万分之一元的单价变化不会改变本单按分结算的总额。
    const notice = await refreshNotice('sale.create_draft', quoted, { ...options, price: 20.8126 });
    assert.match(notice.title + notice.detail, /单价.*变化/);
    assert.doesNotMatch(notice.title + notice.detail, /补充核对信息|可用量/);
    assert.equal(notice.title.includes('过期'), !!options.expired);
  }
  const reserve = await refreshNotice('sale.reserve', { saleOrderId: 7 }, { available: 4 });
  assert.match(reserve.title + reserve.detail, /可用量.*变化/);
  assert.doesNotMatch(reserve.title + reserve.detail, /单价|价格/);
});

test('仅过期与原因不明的旧摘要都要刷新，不推断具体业务字段变化', async () => {
  for (const options of [{ expired: true }, { unknown: true }, { legacy: true, unknown: true }]) {
    const notice = await refreshNotice('sale.create_draft', order, options);
    assert.equal(notice.title.includes('过期'), !!options.expired);
    assert.match(notice.title, /预览.*更|预览.*刷新/);
    assert.doesNotMatch(notice.title + notice.detail, /变动|变化|补充核对信息/);
  }
});

test('确认前重名或查看权限被收回均不写单', async () => {
  const client = fixture();
  const { confirm } = await pending(client, { ...order, carrierName: carrier.name });
  client.carriers.push(namesake);
  await assert.rejects(() => confirm(1), /承运商.*编号/);
  client.carriers = [carrier];
  await assert.rejects(() => confirm(1, seller), { status: 403 });
  assert.equal(client.writes.length, 0);
});

test('承运商授权只约束选用承运商的卡片，撤权后遮盖明细，恢复权限仍可查看原回执', async () => {
  for (const selection of [{ carrierId: carrier.id }, { carrierName: carrier.name }]) {
    const client = fixture();
    const args = { ...order, ...selection };
    const { proposal, confirm } = await pending(client, args);
    const visible = (user, p) => sanitizeProposalWithLiveAccess(user, p, registry);
    const restricted = visible(seller, proposal);
    assert.equal(restricted.redacted, true);
    assert.equal(restricted.exportable, false);
    assert.ok(!JSON.stringify(restricted).includes(carrier.name));
    const meta = collectToolExecutionAuthMeta({ toolName: sale.name, tool: sale, argsObj: args, actor });
    assert.ok(meta.requiredPermissions.includes('carrier.view'));
    const result = await confirm(1);
    assert.ok(result.proposal.verification.verified);
    assert.equal(visible(seller, result.proposal).verification, null);
    const again = await confirm(1);
    assert.equal(again.alreadyDone, true);
    assert.deepEqual(visible(actor, again.proposal).verification, result.proposal.verification);
    assert.equal(client.writes.length, 1);
  }
  const plain = await pending(fixture(), order);
  assert.ok(!sanitizeProposalWithLiveAccess(seller, plain.proposal, registry).redacted);
  assert.equal((await plain.confirm(1, seller)).status, 'succeeded');
  assert.equal(evaluateToolActionAuthorization(seller, 'erp.get_document', { docType: 'sale', id: 7 }).allowed, true);
});

const deniedWithoutCard = err => err.status === 403 && err.code === 'PERMISSION_DENIED' && !err.proposal;

test('承运商撤权后旧版本确认不带卡片明细，恢复权限后仍需核对新版', async () => {
  const client = fixture();
  const { confirm } = await pending(client, { ...order, carrierName: carrier.name });
  client.carriers = [namesake];
  assert.equal((await confirm(1)).status, 'refreshed');
  await assert.rejects(() => confirm(1, seller), deniedWithoutCard);
  await assert.rejects(() => confirm(1), { code: 'PREVIEW_REVISION_CONFLICT' });
  assert.equal(client.writes.length, 0);
  assert.equal((await confirm(2)).status, 'succeeded');
  await assert.rejects(() => confirm(2, seller), deniedWithoutCard);
  assert.equal((await confirm(2)).alreadyDone, true);
  assert.equal(client.writes.length, 1);
});

test('结果不明时承运商撤权不得读取回执，恢复权限按原键核验且不重复创建', async () => {
  const client = fixture();
  const post = client.post.bind(client);
  const queries = [];
  client.post = async (...params) => {
    const response = await post(...params);
    if (params[0] === '/api/assistant/order-check') return response;
    throw Object.assign(new Error('模拟回执中断'), { kind: 'unknown' });
  };
  client.requestStatus = async (key, action) => {
    queries.push({ key, action });
    return { status: 'success', resourceId: 7, data: { id: 7, orderNo: 'SL7' } };
  };
  const { proposal, confirm, recover } = await pending(client, { ...order, carrierId: carrier.id });
  assert.equal((await confirm(1)).status, 'result_unknown');
  await assert.rejects(() => recover(seller), deniedWithoutCard);
  await assert.rejects(() => confirm(1, seller), deniedWithoutCard);
  assert.deepEqual(queries, []);
  client.carriers = new Error('不再重做预检');
  assert.equal((await recover()).proposal.verification.recoveredFromReceipt, true);
  assert.equal((await confirm(1)).alreadyDone, true);
  assert.deepEqual(queries, [{ key: proposal.requestKey, action: 'sale.create' }]);
  assert.equal(client.writes.length, 1);
});
