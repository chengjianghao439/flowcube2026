// 确定性安全与数值守卫：精度防线、整数分算术、新鲜度哈希、凭据脱敏与精确计算引擎。
import { createHash } from 'node:crypto';

const WAREHOUSE_KEYS = new Set([
  'warehouseId',
  'warehouse_id',
  'fromWarehouseId',
  'from_warehouse_id',
  'toWarehouseId',
  'to_warehouse_id',
  'currentWarehouseId',
  'current_warehouse_id',
  'sourceWarehouseId',
  'targetWarehouseId',
]);

const WAREHOUSE_LIST_KEYS = new Set(['warehouseIds', 'warehouse_ids', 'warehouseIdsSnapshot']);

// 对已解析的工具结果遍历全部来源。展示会裁剪行数和文本，授权依据必须在此之前留全。
export function extractWarehouseIdsDeep(input) {
  const ids = new Set();
  const seen = new Set();
  const add = value => {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  };
  const pending = [input];
  while (pending.length) {
    const node = pending.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) pending.push(node[i]);
      continue;
    }
    for (const [key, value] of Object.entries(node)) {
      if (WAREHOUSE_KEYS.has(key)) add(value);
      else if (WAREHOUSE_LIST_KEYS.has(key) && Array.isArray(value)) value.forEach(add);
      else if (value && typeof value === 'object') pending.push(value);
    }
  }
  return [...ids];
}

export function validateQty(qty, { allowDecimal = true, label = '数量' } = {}) {
  const n = Number(qty);
  if (!Number.isFinite(n) || n <= 0) {
    return { code: 'QTY_INVALID', message: `${label} ${qty} 无效，必须为正数` };
  }
  const raw = String(qty).trim();
  const strMatch = /^\+?(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!strMatch) {
    return { code: 'QTY_INVALID', message: `${label} ${qty} 格式无效，请输入正数` };
  }
  const frac = (strMatch[2] || '').replace(/0+$/, '');
  if (frac.length > 2) {
    return { code: 'QTY_DECIMALS_EXCEEDED', message: `${label} ${qty} 超过两位小数，系统不接受（不会自动四舍五入），请修正` };
  }
  const scaled = Math.round(n * 100);
  if (Math.abs(n * 100 - scaled) > 1e-6) {
    return { code: 'QTY_DECIMALS_EXCEEDED', message: `${label} ${qty} 超过两位小数，系统不接受（不会自动四舍五入），请修正` };
  }
  if (!allowDecimal && scaled % 100 !== 0) {
    return { code: 'QTY_INTEGER_REQUIRED', message: `${label} ${qty} 不是整数，该商品不允许小数数量，请修正` };
  }
  return null;
}

export function validateMoneyCents(yuan, { allowZero = false, label = '金额' } = {}) {
  const n = Number(yuan);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0) || n > 1000000000) {
    return { code: 'AMOUNT_INVALID', message: `${label} ${yuan} 无效` };
  }
  const cents = Math.round(n * 100);
  if (Math.abs(n * 100 - cents) > 1e-6) {
    return { code: 'AMOUNT_DECIMALS_EXCEEDED', message: `${label} ${yuan} 超过分（两位小数），系统不自动舍入，请核对` };
  }
  return null;
}

export function toCents(yuan) {
  return amountCents(yuan, 1);
}

// 十进制相乘后再按分取整，不能先把单价舍入到分。
export function amountCents(price, quantity) {
  const decimal = value => {
    const rawStr = String(value).trim().toLowerCase();
    if (rawStr.length > 64 || !Number.isFinite(Number(rawStr))) throw new Error('金额不是有效数字');
    const match = rawStr.match(/^(-?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/);
    if (!match) throw new Error('金额格式不正确');
    const exp = Number(match[4] || 0);
    if (!Number.isSafeInteger(exp) || Math.abs(exp) > 18) throw new Error('金额超过安全计算范围，请人工处理');
    const scale = (match[3] || '').length - exp;
    if (Math.abs(scale) > 30) throw new Error('金额超过安全计算范围，请人工处理');
    return { n: BigInt(`${match[1]}${match[2]}${match[3] || ''}`), scale };
  };
  const a = decimal(price);
  const b = decimal(quantity);
  const scale = a.scale + b.scale - 2;
  if (Math.abs(scale) > 40) throw new Error('金额超过安全计算范围，请人工处理');
  const raw = a.n * b.n;
  const divisor = 10n ** BigInt(Math.max(0, scale));
  const absolute = raw < 0n ? -raw : raw;
  const cents = scale <= 0
    ? raw * 10n ** BigInt(-scale)
    : (raw < 0n ? -1n : 1n) * ((absolute + divisor / 2n) / divisor);
  const result = Number(cents);
  if (!Number.isSafeInteger(result)) throw new Error('金额超过安全计算范围，请人工处理');
  return result;
}

export function formatYuan(cents) {
  const n = Number(cents || 0);
  return (n / 100).toFixed(2);
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export function computePreflightHash(snapshot) {
  return createHash('sha256').update(stableStringify(snapshot)).digest('hex');
}

export function diffPreview(before, after) {
  const diffs = [];
  const beforeLines = Array.isArray(before?.lines) ? before.lines : [];
  const afterLines = Array.isArray(after?.lines) ? after.lines : [];
  const key = l => `${l.productId ?? l.recordId ?? l.key ?? ''}`;
  const bMap = new Map(beforeLines.map(l => [key(l), l]));
  const aMap = new Map(afterLines.map(l => [key(l), l]));
  for (const b of beforeLines) {
    if (!aMap.has(key(b))) diffs.push({ key: key(b), field: 'line', before: '原有行', after: null });
  }
  for (const a of afterLines) {
    const b = bMap.get(key(a));
    if (!b) { diffs.push({ key: key(a), field: 'line', before: null, after: '新增行' }); continue; }
    if (b.qty !== undefined && a.qty !== undefined && Number(b.qty) !== Number(a.qty)) {
      diffs.push({ key: key(a), field: 'qty', before: b.qty, after: a.qty });
    }
    if ((b.unit ?? null) !== (a.unit ?? null)) {
      diffs.push({ key: key(a), field: 'unit', before: b.unit ?? null, after: a.unit ?? null });
    }
    if (b.unitPriceCents !== a.unitPriceCents || b.unitPrice !== a.unitPrice) {
      diffs.push({ key: key(a), field: 'unitPrice', before: b.unitPrice ?? b.unitPriceCents, after: a.unitPrice ?? a.unitPriceCents });
    }
    if (b.available !== undefined && a.available !== undefined && Number(b.available) !== Number(a.available)) {
      diffs.push({ key: key(a), field: 'available', before: b.available, after: a.available });
    }
    if (b.balanceCents !== undefined && a.balanceCents !== undefined && Number(b.balanceCents) !== Number(a.balanceCents)) {
      diffs.push({ key: key(a), field: 'balanceCents', before: b.balanceCents, after: a.balanceCents });
    }
  }
  if (before?.totalCents !== undefined && after?.totalCents !== undefined && Number(before.totalCents) !== Number(after.totalCents)) {
    diffs.push({ key: null, field: 'totalCents', before: before.totalCents, after: after.totalCents });
  }
  return diffs;
}

const SECRET_RE = /(?:password|passwd|secret|api[_-]?key|token|口令|密码)\s*[:=：]?\s*\S+/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._-]{10,}/gi;
const SK_RE = /\bsk-[A-Za-z0-9_-]{12,}/gi;
const PHONE_RE = /(?<!\d)1[3-9]\d{9}(?!\d)/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function redactSensitiveText(input) {
  if (typeof input !== 'string') return input;
  return input
    .replace(BEARER_RE, 'Bearer [REDACTED]')
    .replace(SK_RE, '[REDACTED_KEY]')
    .replace(SECRET_RE, '[已脱敏敏感字段]')
    .replace(PHONE_RE, m => `${m.slice(0, 3)}****${m.slice(-4)}`)
    .replace(EMAIL_RE, '[已遮盖邮箱]');
}

export function redactSensitiveValue(value, depth = 0) {
  if (value == null) return value;
  if (depth > 8) return '[已省略深层字段]';
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.slice(0, 100).map(v => redactSensitiveValue(v, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/^(?:password|passwd|(?:access[_-]?|refresh[_-]?)?token|api[_-]?key|secret|authorization|cookie)$/i.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

// 只读计算器先把有限数的十进制表示对齐，再求和、求比和舍入。
// 不先做浮点除法，避免百分比文案和数值在半位上分歧。
function alignDecimals(numbers) {
  let places = 0;
  const parts = numbers.map(n => {
    const [mantissa, exponent] = String(n).split('e');
    const scale = (mantissa.split('.')[1]?.length || 0) - Number(exponent || 0);
    places = Math.max(places, scale);
    return { int: BigInt(mantissa.replace('.', '')), scale };
  });
  return {
    units: 10n ** BigInt(places),
    values: parts.map(p => p.int * 10n ** BigInt(places - p.scale)),
  };
}

function roundedQuotient(top, bottom, digits) {
  const negative = (top < 0n) !== (bottom < 0n);
  const magnitude = (top < 0n ? -top : top) * 10n ** BigInt(digits);
  const divisor = bottom < 0n ? -bottom : bottom;
  const scaled = Number((magnitude + divisor / 2n) / divisor);
  return checkedDecimal(negative && scaled ? -scaled : scaled, digits);
}

// 安全整数除回小数后也可能无法精确显示末位。核对实际输出，避免返回近似值。
function checkedDecimal(scaled, digits) {
  const value = scaled / 10 ** digits;
  if (!Number.isSafeInteger(scaled) || Number(value.toFixed(digits).replace('.', '')) !== scaled) {
    throw new Error('结果超过安全计算范围，请降低精度或分批核对');
  }
  return value;
}

function addCents(a, b) {
  const result = a + b;
  if (!Number.isSafeInteger(result)) throw new Error('金额超过安全计算范围，请人工处理');
  return result;
}

// 精确十进制/分计算器（供 math_calculate 工具调用，防止模型浮点心算误差）
export function calculatePrecise({ operation, values = [], items = [], numerator, denominator, decimals = 2 }) {
  const safeDecimals = Number.isInteger(Number(decimals)) ? Math.min(Math.max(Number(decimals), 0), 6) : 2;

  if (operation === 'sum_cents') {
    const cents = values.reduce((acc, v) => addCents(acc, toCents(v)), 0);
    return { cents, yuan: formatYuan(cents), value: checkedDecimal(cents, 2) };
  }
  if (operation === 'line_totals') {
    const breakdown = items.map((item, idx) => {
      const c = amountCents(item.unitPrice, item.qty);
      return { index: idx, label: item.label || `#${idx + 1}`, qty: Number(item.qty), unitPrice: Number(item.unitPrice), lineCents: c, lineYuan: checkedDecimal(c, 2).toFixed(2) };
    });
    const totalCents = breakdown.reduce((s, r) => addCents(s, r.lineCents), 0);
    return { breakdown, totalCents, totalYuan: formatYuan(totalCents), total: checkedDecimal(totalCents, 2) };
  }
  if (operation === 'diff_cents') {
    if (values.length < 2) throw new Error('diff_cents 至少需要两个金额 [被减数, 减数]');
    let cents = toCents(values[0]);
    for (let i = 1; i < values.length; i++) cents = addCents(cents, -toCents(values[i]));
    return { cents, yuan: formatYuan(cents), value: checkedDecimal(cents, 2) };
  }
  if (operation === 'ratio' || operation === 'growth_rate') {
    const num = Number(numerator);
    const den = Number(denominator);
    if (!Number.isFinite(num) || !Number.isFinite(den)) throw new Error('分子与分母必须为有效数字');
    if (den === 0) return { ratio: null, percentage: null, note: '分母为 0，无法计算比例' };
    const { values: [current, base] } = alignDecimals([num, den]);
    const top = operation === 'growth_rate' ? current - base : current;
    const percentageValue = roundedQuotient(top * 100n, base, safeDecimals);
    return {
      ratio: roundedQuotient(top, base, safeDecimals),
      percentage: `${percentageValue.toFixed(safeDecimals)}%`,
      percentageValue,
    };
  }
  if (operation === 'sum' || operation === 'avg' || operation === 'min' || operation === 'max') {
    const nums = values.map(Number);
    if (!nums.length || nums.some(n => !Number.isFinite(n))) throw new Error('values 必须是非空有效数字数组');
    const count = nums.length;
    if (operation === 'min') return { value: nums.reduce((a, b) => Math.min(a, b)), count };
    if (operation === 'max') return { value: nums.reduce((a, b) => Math.max(a, b)), count };
    const aligned = alignDecimals(nums);
    const total = aligned.values.reduce((a, b) => a + b, 0n);
    const sum = roundedQuotient(total, aligned.units, safeDecimals);
    if (operation === 'sum') return { value: sum, count };
    return { value: roundedQuotient(total, aligned.units * BigInt(count), safeDecimals), sum, count };
  }
  throw new Error(`不支持的精确计算操作：${operation}`);
}
