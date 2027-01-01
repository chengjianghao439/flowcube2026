import { receiptFact } from './context.js';
import { restoreToolName } from './tools/registry.js';

// 仅接受能由同一组回执完整证明的汇总。动作和资源由工具声明，不能由模型自行定义。
function matchesCount(content, records, effect) {
  if (!effect || !records.every(row => row.tool === records[0].tool)) return false;
  const match = /^(?:我)?(?:已(?:经)?)?([\p{L}]+?)(\d+|[一二两三四五])[笔项张份个]([\p{L}]+)(?:[,，](?:全部|均)?成功)?[。.!！]?$/u
    .exec(content.normalize('NFKC').replace(/\s/gu, ''));
  if (!match || match[1] !== effect.verb || match[3] !== effect.object) return false;
  const count = Number(match[2]) || '〇一二三四五'.indexOf(match[2].replace('两', '二'));
  return count === records.length;
}

// 任何带编号、状态或办理结果的续答都交由原回执呈现，非业务性的简短回应可以保留。
export function needsReceipt(text) {
  const statement = text.normalize('NFKC').replace(/\s+/gu, '');
  return !statement || /[\p{N}]|已(?!核对|查阅|查看|阅读|知悉)|成功|完毕|完成|办妥|办好|\[\[receipt\]\]/u.test(statement);
}

export function approvalReport(approval, source, registry, proposals) {
  if (source?.redacted) return { summary: '当前权限已变化，请查看仍可访问的操作卡片。' };
  const { statuses } = approval;
  const requested = source?.toolCalls?.filter(tc =>
    registry.get(restoreToolName(tc?.function?.name || ''))?.riskTier === 'R2') || [];
  const total = Math.max(requested.length, statuses.length);
  const succeeded = statuses.filter(s => s === 'succeeded').length;
  const failed = statuses.filter(s => s === 'failed').length;
  const cancelled = statuses.filter(s => s === 'rejected').length;
  const unsubmitted = total - statuses.length;
  const matching = proposals.filter(p => !p.redacted && p.messageId === approval.messageId &&
    requested.some(tc => tc.id === p.toolCallId && restoreToolName(tc.function.name) === p.toolName));
  const verified = new Set(matching.map(p => p.toolCallId)).size === matching.length &&
    new Set(matching.map(p => p.id)).size === matching.length
    ? matching.map(receiptFact).filter(f => f.verified) : [];
  if (succeeded && succeeded === total && verified.length === total) {
    const text = verified.map(f => {
      const label = registry.get(f.tool)?.label || '操作';
      const number = /^[a-zA-Z0-9._/-]{1,80}$/.test(f.documentNo || '') ? f.documentNo : null;
      return '已核验「' + label + '」' + (number ? '，单号 ' + number : '') + '。';
    }).join('\n');
    return { receipt: { text, matches: content => matchesCount(content, verified, registry.get(verified[0].tool)?.effect) } };
  }
  if (succeeded && verified.length !== succeeded) return { summary: '请核对原操作卡片及回执，暂时不能确认每项结果。' };
  const summary = total > 1
    ? ['本批共 ' + total + ' 项', '成功 ' + succeeded + ' 项',
      failed && '失败 ' + failed + ' 项', cancelled && '已取消 ' + cancelled + ' 项',
      unsubmitted && '未提交 ' + unsubmitted + ' 项']
      .filter(Boolean).join('，') + '。请核对操作卡片和预检提示。' + (succeeded ? '不要重复提交已成功的操作。' : '')
    : null;
  return { summary };
}
