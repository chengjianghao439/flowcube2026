export function collectWarehouseIds(...ids) {
  return [...new Set(ids.flat().map(Number).filter(n => Number.isSafeInteger(n) && n > 0))];
}

export function assertCleanResult(err) {
  if (err) {
    const e = new Error(err.message);
    e.code = err.code;
    e.status = 400;
    throw e;
  }
}

function documentId(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^[1-9]\d*$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export async function loadOrderProduct(client, productId) {
  const id = documentId(productId);
  const product = id && await client.get('/api/products/' + id);
  if (!id || documentId(product?.id) !== id) {
    throw Object.assign(new Error('无法核对原商品，请重新选择商品后再试。'), {
      status: 400, code: 'PRODUCT_DETAIL_MISMATCH',
    });
  }
  const flag = Object.hasOwn(product, 'allowDecimalQty') ? product.allowDecimalQty : product.allow_decimal_qty;
  // 与 products.service 和 qtyPrecision 的显式 NULL 兼容。无字段时不擅自放开小数。
  // 兼容展示的默认单位不能作为采购历史报价的匹配依据。
  return { ...product, detailUnit: product.unit, unit: product.unit || '个', allowDecimalQty: flag === null || Number(flag) === 1 };
}

// 创建必须取得可核对的原单 ID。占库修改已有订单，成功时允许返回空 data。
export function documentVerification({ endpoint, route, numberField = 'orderNo', fields = [], existingOrder = false, nestedOrder = false }) {
  function resolveDocumentId(result, args, resourceId) {
    const ids = existingOrder
      ? [args?.saleOrderId]
      : [result?.id, nestedOrder ? result?.order?.id : null];
    if (resourceId != null) ids.push(resourceId);
    const supplied = ids.filter(id => id != null);
    const id = documentId(supplied[0]);
    return id && supplied.every(raw => documentId(raw) === id) ? id : null;
  }
  const routeFor = id => typeof route === 'function' ? route(id) : route;
  function matchesDocument(result, args, doc) {
    const id = resolveDocumentId(result, args);
    if (!id || documentId(doc?.id) !== id) return false;
    // 占库写入的返回值可能是事件，原单身份只来自确认时的销售单。
    const supplied = existingOrder ? [] : [result?.[numberField], nestedOrder ? result?.order?.[numberField] : null];
    const numbers = [...supplied, doc[numberField]].filter(v => v != null && v !== '');
    return numbers.every(v => typeof v === 'string' && v === numbers[0]);
  }
  return {
    resolveDocumentId,
    matchesVerification(result, args, check) {
      if (!matchesDocument(result, args, check)) return false;
      const expected = !existingOrder && (result?.[numberField] ?? (nestedOrder ? result?.order?.[numberField] : null));
      if (expected && check[numberField] !== expected) return false;
      // 历史卡片可能保留其他单号字段，不能让界面或导出优先选中另一张单。
      if (Object.entries(check).some(([key, value]) =>
        key.endsWith('No') && value != null && value !== check[numberField])) return false;
      return check.route == null || check.route === routeFor(documentId(check.id));
    },
    async verify(client, result, args) {
      const id = resolveDocumentId(result, args);
      if (!id) return { verified: false, warning: '缺少有效单据编号，请核对原执行结果。' };
      const doc = await client.get(endpoint + '/' + id);
      const number = existingOrder ? null : (result?.[numberField] ?? (nestedOrder ? result?.order?.[numberField] : null));
      if (!matchesDocument(result, args, doc)) {
        return { verified: false, warning: '未能匹配原单，请核对业务页面，切勿重复提交。' };
      }
      return {
        verified: true, id, [numberField]: doc[numberField] ?? number ?? null,
        status: doc.status ?? null, route: routeFor(id),
        ...Object.fromEntries(fields.map(field => [field, doc[field] ?? null])),
      };
    },
  };
}

// 只在一次预检内共用相同参数的读操作。再次确认必须重新取价。
export function orderReader(client) {
  const values = new Map();
  return {
    async get(path) {
      if (!values.has(path)) values.set(path, Promise.resolve().then(() => client.get(path)));
      return values.get(path);
    },
  };
}

export function inspectionAlerts(result) {
  const alerts = Array.isArray(result?.alerts) ? result.alerts : [];
  return result?.inspectionStatus === 'limited' ? [
    ...alerts, { severity: 'info', title: '巡检范围有限', detail: '无法读取往来档案，请人工核实包装与物流要求。' },
  ] : alerts;
}

export function unavailableInspection(error) {
  if (error?.name === 'AbortError' || error?.status === 401) throw error;
  return { alerts:[{ severity:'warning', title:'巡检未完成', detail:'本次未能核对往来习惯，请自行核实或重新生成预览。' }] };
}
