// 仅读取服务端已经计算的分仓结果。不能用合仓实存减合仓预占重新推算可用。
const metrics = ['onHand','reservedQty','available','expectedQty','atp','pickableQty'];
const units = value => Math.round(value * 100);
const validQty = n => typeof n === 'number' && n >= 0 && Number.isSafeInteger(units(n)) && units(n) / 100 === n;

export function completeStock(data) {
  const rows = data?.warehouses;
  if (data?.action !== 'product_stock' || !Array.isArray(rows) || !rows.length || !data.unit ||
      !Number.isFinite(Date.parse(data.asOf)) || !Array.isArray(data.warehouseIds) ||
      rows.length !== data.warehouseIds.length || new Set(data.warehouseIds).size !== rows.length) return false;
  if (!rows.every((row, i) => row?.warehouseName && row.warehouseId === data.warehouseIds[i] &&
      metrics.every(key => validQty(row[key])))) return false;
  return metrics.every(key => validQty(data[key]) &&
    rows.reduce((sum, row) => sum + units(row[key]), 0) === units(data[key]));
}

const labels = new Map([
  ['现货可用','available'], ['现货','available'], ['可用','available'], ['可用量','available'],
  ['可承诺','atp'], ['可承诺量','atp'], ['atp','atp'], ['实存','onHand'], ['现存','onHand'], ['在库','onHand'],
  ['已预占','reservedQty'], ['预占','reservedQty'], ['预计到货','expectedQty'], ['在途','expectedQty'],
  ['未锁实物','pickableQty'], ['未锁定实物','pickableQty'],
]);
const quantity = /(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(公斤|千克|毫米|厘米|平方[米]?|件|副|套|个|箱|米|条|包|支|根|张|只|对|台|盒|片|组|把|块|卷|瓶|双|吨|袋|元|%|斤|kg|mm|cm)?/giu;
const metric = new RegExp([...labels.keys()].sort((a,b)=>b.length-a.length).join('|'), 'giu');
const shipping = /(?:能|可(?:以)?|能够)(?:马上|今天|立即|直接|现在)?发(?:货|出)?/u;
const total = /合计|总计|共计|各仓共|所有仓|全部仓|全仓合并|跨仓合计/u;
const normal = value => String(value || '').normalize('NFKC').replace(/[*_~]/gu,'');

// 逐句按“商品、仓、字段、单位”核对。没有绑定仓库的表格及多对象歧义不靠猜测拼接。
export function stockClaimsAgree(text, snapshots) {
  if (!snapshots.length) return true;
  let scope = snapshots;
  let warehouse = null;
  for (const part of text.split(/(?<=[。！？!?\n])|[；;，、]|,(?!\d{3}(?:[,\s.]|$))/u)) {
    const mentioned = snapshots.filter(s => (s.productCode && part.includes(normal(s.productCode))) ||
      (s.productName && part.includes(normal(s.productName))));
    if (mentioned.length) {
      scope = mentioned;
      warehouse = null;
    }
    const names = new Set(scope.flatMap(s=>s.warehouses.map(w=>normal(w.warehouseName))).filter(name=>name && part.includes(name)));
    const distinct = [...names].filter(name=>![...names].some(other=>other !== name && other.includes(name)));
    if (distinct.length) warehouse = distinct.length === 1 ? distinct[0] : null;
    if (total.test(part)) warehouse = null;
    const fields = [...part.matchAll(metric)];
    if ((fields.length || shipping.test(part)) && /\d/u.test(part)) {
      if (shipping.test(part)) return false;
      let body = part;
      for (const s of scope) {
        if (s.productCode) body = body.replaceAll(normal(s.productCode),'');
        if (s.productName) body = body.replaceAll(normal(s.productName),'');
      }
      for (const name of distinct) body = body.replaceAll(name,'');
      body = body.replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?|\d{1,2}:\d\d(?::\d\d)?/gu,'');
      const values = [...body.matchAll(quantity)];
      if (values.length) {
        if (distinct.length > 1 || fields.length !== values.length) return false;
        const possible = scope.flatMap(s => {
          const rows = warehouse ? s.warehouses.filter(w=>normal(w.warehouseName)===warehouse) : [s];
          return rows.map(row => ({row,unit:s.unit}));
        });
        // 多个不同对象不能借用其中一个的数值。
        if (!possible.length || !possible.every(({row,unit})=>values.every((v,i) =>
          (!v[2] || v[2] === unit) && Number(v[1].replaceAll(',','')) === row[labels.get(fields[i][0].toLowerCase())]
        ))) return false;
      }
    }
    if (/[。！？!?\n]$/u.test(part)) { scope = snapshots; warehouse = null; }
  }
  return true;
}
