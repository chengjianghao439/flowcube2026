import { createHash } from 'node:crypto';
import { stableStringify } from './guards.js';

// 只比较公开参数与实得内容。未声明参数不能制造进度，后端确实返回新数据时仍是一次新查询。
// 这里只做本轮进度比较，不影响实际调用、权限、审计或缓存使用的完整参数。
export function workKey(result, registry) {
  const spec = registry.get(result.toolName)?.parameters?.properties;
  const args = Object.entries(result.args || {});
  const declared = args.filter(([k]) => spec && Object.hasOwn(spec, k));
  if (declared.length === args.length) return stableStringify([result.toolName, result.args]);
  const data = result.payload?.data;
  const evidence = data && typeof data === 'object' && !Array.isArray(data) ? { ...data } : data;
  if (evidence && typeof evidence === 'object') delete evidence.asOf;
  const digest = createHash('sha256').update(stableStringify(evidence ?? null)).digest('hex');
  return stableStringify([result.toolName, Object.fromEntries(declared), digest]);
}

// 仅在同一轮内比较结构化操作。话术变化、缓存次数和调用编号都不能制造新进展。
export function progressGuard() {
  const signatures = [];
  let failures = 0;
  let lastError;
  let repeats = 0;
  const reset = () => {
    signatures.length = 0;
    failures = repeats = 0;
    lastError = null;
  };
  return {
    reset,
    observe(results, registry, keys = results.map(r => workKey(r, registry))) {
      if (!results.length || results.some(r => registry.get(r.toolName)?.riskTier !== 'R0' && r.status === 'ok')) {
        reset();
        return false;
      }
      const entries = results.map((r,i) => stableStringify([keys[i], r.status, r.errorCode]));
      const signature = [...new Set(entries)].sort().join('\n');
      const issues = results.filter(r => r.status !== 'ok');
      if (issues.length === results.length) {
        const kind = issues.map(r => r.toolName + ':' + r.errorCode).sort().join('|');
        failures = kind === lastError ? failures + 1 : 1;
        lastError = kind;
        if (failures >= 3 || (failures >= 2 && issues.every(r => r.status === 'denied'))) return true;
      } else failures = 0;
      signatures.push(signature);
      repeats = signatures.slice(0, -1).includes(signature) ? repeats + 1 : 0;
      for (const size of [1, 2, 3]) {
        const span = size === 1 ? 4 : size * 3;
        if (signatures.length >= span && signatures.slice(-span + size)
          .every((entry, i) => entry === signatures[signatures.length - span + i])) return true;
      }
      return false;
    },
    hint() {
      if (failures) return '上步出现缺口。权限不足立即停止，参数不能修正时只问一个关键条件，不重复失败的请求。';
      return repeats >= 2 ? '已有查询在重复，请交付已核实的部分并说明缺口，继续查询必须带来新证据。' : '';
    },
  };
}
