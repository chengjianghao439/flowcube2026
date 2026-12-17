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

export function extractWarehouseIdsDeep(input, maxDepth = 6) {
  const ids = new Set();
  const seen = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > maxDepth || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length && i < 200; i++) visit(node[i], depth + 1);
      return;
    }
    for (const [key, val] of Object.entries(node)) {
      if (WAREHOUSE_KEYS.has(key)) {
        const n = Number(val);
        if (Number.isSafeInteger(n) && n > 0) ids.add(n);
      } else if (WAREHOUSE_LIST_KEYS.has(key) && Array.isArray(val)) {
        for (const item of val) {
          const n = Number(item);
          if (Number.isSafeInteger(n) && n > 0) ids.add(n);
        }
      } else if (val && typeof val === 'object') {
        visit(val, depth + 1);
      }
    }
  };
  visit(input, 0);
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

// 精确十进制/分计算器（供 math_calculate 工具调用，防止模型浮点心算误差）
export function calculatePrecise({ operation, values = [], items = [], numerator, denominator, decimals = 2 }) {
  const safeDecimals = Math.min(Math.max(Number(decimals) || 2, 0), 6);
  const scaleFactor = 10 ** safeDecimals;
  const roundFixed = n => Number(Math.round(n * scaleFactor) / scaleFactor);

  if (operation === 'sum_cents') {
    const cents = values.reduce((acc, v) => acc + toCents(v), 0);
    return { cents, yuan: formatYuan(cents), value: Number(formatYuan(cents)) };
  }
  if (operation === 'line_totals') {
    const breakdown = items.map((item, idx) => {
      const c = amountCents(item.unitPrice, item.qty);
      return { index: idx, label: item.label || `#${idx + 1}`, qty: Number(item.qty), unitPrice: Number(item.unitPrice), lineCents: c, lineYuan: formatYuan(c) };
    });
    const totalCents = breakdown.reduce((s, r) => s + r.lineCents, 0);
    return { breakdown, totalCents, totalYuan: formatYuan(totalCents), total: Number(formatYuan(totalCents)) };
  }
  if (operation === 'diff_cents') {
    if (values.length < 2) throw new Error('diff_cents 至少需要两个金额 [被减数, 减数]');
    let cents = toCents(values[0]);
    for (let i = 1; i < values.length; i++) cents -= toCents(values[i]);
    return { cents, yuan: formatYuan(cents), value: Number(formatYuan(cents)) };
  }
  if (operation === 'ratio' || operation === 'growth_rate') {
    const num = Number(numerator);
    const den = Number(denominator);
    if (!Number.isFinite(num) || !Number.isFinite(den)) throw new Error('分子与分母必须为有效数字');
    if (den === 0) return { ratio: null, percentage: null, note: '分母为 0，无法计算比例' };
    const ratio = operation === 'growth_rate' ? (num - den) / den : num / den;
    return {
      ratio: roundFixed(ratio),
      percentage: `${(ratio * 100).toFixed(safeDecimals)}%`,
      percentageValue: roundFixed(ratio * 100),
    };
  }
  if (operation === 'sum' || operation === 'avg' || operation === 'min' || operation === 'max') {
    const nums = values.map(Number);
    if (!nums.length || nums.some(n => !Number.isFinite(n))) throw new Error('values 必须是非空有效数字数组');
    const sum = nums.reduce((a, b) => a + b, 0);
    if (operation === 'sum') return { value: roundFixed(sum), count: nums.length };
    if (operation === 'avg') return { value: roundFixed(sum / nums.length), sum: roundFixed(sum), count: nums.length };
    if (operation === 'min') return { value: Math.min(...nums), count: nums.length };
    return { value: Math.max(...nums), count: nums.length };
  }
  throw new Error(`不支持的精确计算操作：${operation}`);
}
