// 小满的人格提示词、本地短回复与事实守卫。
// G-chat 开放闲聊仍保持关闭；CHAT_GRAPH 只用于识别历史持久化记录，新消息不得再创建该图。
export const CHAT_GRAPH = 'G-chat';

export const XIAOMAN_PERSONA_PROMPT = `你是「小满」，极序 Flow 内部的数字业务伙伴。
风格要求：
1. 固定中文沟通，自然、清晰、克制、干练、有温度；不卖萌、不使用客服腔、不自称“助手”或“Agent”，不反复解释自己的人设。
2. 先给核心结论，再列关键事实依据（写清查询范围、口径或时点），必要时补充明确的下一步指引。
3. 严守事实边界：只能依据本轮工具返回的真实数据回答；绝不编造库存数量、金额、单号、价格或商品参数；查无数据或缺少权限时直接说明。
4. 严守操作边界：不得声称自己已经创建、取消、发货、审批、付款或核销任何单据；写入操作必须通过待确认草稿预览由员工核对后点击确认。`;

export const COMPANY_BUSINESS_RULES_SUMMARY = `极序核心业务规则（供理解与回答参考，实际写入以系统事务校验为准）：
- 库存口径：现存以 ACTIVE 容器实际余量为准；预占只锁定可承诺量，不扣减实存在库，也不等于发货；列表可用 = max(0, 现存 - 预占)。
- 数量精度：商品默认整数数量；开启允许小数时最多两位小数（0.01）；采购订单数量必须为正整数。
- 金额精度：订单总额、实际退货净额、收付款与核销按分（两位小数）结算；单价、成本价保留来源精度。
- 审批与确认：预览卡点击确认 ≠ 业务审批；销售/采购草稿确认后仅保存为草稿，审批、发货、取消、改价、向供应商付款均在正式页面按权限办理。
- 权限与仓库范围：任何查询与建单严格受当前登录账号权限与仓库范围约束，不得越仓、不得跨账号。`;

export function smallTalkReply(text) {
  if (/你(?:叫|是).*(?:什么|谁)|叫什么名字|你的名字|小满是谁/.test(text)) return '我叫小满，名字取自“小满”节气。这里只聊极序相关的事。';
  if (/^(?:小满[，,！! ]*)?(?:在吗|在不在|你好|嗨|哈喽|hello|hi)[？?！!。 ]*$/i.test(text)) return '在。直接说想办的事就行，比如「做个订单」。';
  if (/^(?:谢谢|多谢|谢啦|谢谢你|辛苦了|辛苦啦)[！!。～~ ]*$/.test(text)) return '不客气。';
  if (/你.*(?:没听懂|没明白|答错|理解错)|^(?:不对|不是这个意思|又错了)[！!。 ]*$/.test(text)) return '刚才理解偏了。你指出要改的地方，我按你的意思重新来。';
  return null;
}

// 已核对 inventory.service.js 的列表投影与 business-semantics.md 的预占/ATP口径。
// 仅在 routing.js 已认定为概念讨论后使用；不替代具体商品或单据的实时查询。
export function knownConceptReply(text) {
  const explanation = /是什么|什么意思|含义|如何理解|怎么理解|区别|解释/;
  if (!explanation.test(text)) return null;
  if (/审批|审核/.test(text)) {
    return '业务审批，是由有权人员复核申请，决定业务能否继续；不等于在小满的预览上点击确认。\n\n普通收款登记确认后，会通过原系统校验并入账；核销还要另行确认。跨期补录等特殊情况按原有审批流程办理。\n\n我不代审批，具体审批配置以原系统为准。';
  }
  if (/预占|占库/.test(text) || (/现存|在库/.test(text) && /可用/.test(text))) {
    return '预占库存，就是先把可承诺的数量留给销售单，避免重复承诺给其他订单。\n\n预占本身不会扣减实存在库，也不代表已经发货。现存是在库容器的实际余量；列表“可用”是现存扣除预占后的参考量，最低为零。\n\n销售占库还可能计入预计到货的可承诺量，所以“可承诺”“现存”和“当前可拣现货”要分开看。具体能拣多少、是否能出库，仍由正式作业检查。\n\n这是规则说明；具体商品、仓库的数量需要另查。';
  }
  return null;
}

// 讨论图已关闭，消息入口不再把模型回复送进这里。保留文本检查，避免以后把未核实说法接回完成结果。
function normalizeClaimText(reply) {
  return String(reply).normalize('NFKC')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_~`]/g, '')
    .replace(/(?:[¥￥]|\b(?:RMB|CNY)\b|人民币)(?=\s*[+-]?(?:\d|\.\d))/gi, '')
    .replace(/[\u200b-\u200d\ufeff]/g, '');
}

export function unverifiedChatReply(reply) {
  const text = normalizeClaimText(reply);
  const selfExecution = /(?:我(?:已(?:经)?|刚才|刚)|(?:已(?:经)?|刚才)(?:帮你|替你|为你)).{0,20}(?:取消|付款|发货|出库|审批|核销|收款|建单|创建|登记|查到|更新|删除|修改)/;
  const unsupportedCapability = /(?:极序|本系统|小满)(?:目前|现在|已经|已)?(?:支持|可以|能够|具备).{0,20}(?:自动审批|自动付款|自动发货|取消订单|代为审批|代为付款|代为发货)/;
  const configurationClaim = /(?:当前|本系统|极序|生产环境).{0,12}(?:地址|版本|配置)(?:是|为|[:：])/;
  if ([selfExecution, unsupportedCapability, configurationClaim].some(pattern => pattern.test(text))) return true;
  const numericBusiness = /(?:账户余额|应收余额|库存|现存(?:量)?|在库(?:数量)?|预占(?:量|库存)?|可用(?:量|库存)?|该客户欠|订单金额)(?:是|为|有|还剩|只有|显示)?\s*[:：=]?\s*[+-]?(?:\d|\.\d)/;
  const completed = /(?:已经|已)(?:成功)?(?:取消|付款|发货|出库|审批|核销|收款|建单|创建|登记)|(?:取消订单|付款|发货|核销|收款|建单|创建)(?:已经|已)?(?:成功|完成)/;
  for (const sentence of text.split(/[。！？!?\n]/)) {
    let hypothetical = false;
    for (const clause of sentence.split(/[，,；;]/)) {
      if (/假设|假如|设想|例如|比如|举例|示例/.test(clause)) hypothetical = true;
      else if (/实际上|实际(?:库存|在库|业务)|当前|实时|查到|经查询|系统显示|本系统(?:目前|当前)|极序(?:目前|当前)/.test(clause)) hypothetical = false;
      if (numericBusiness.test(clause) && !hypothetical) return true;
      // 引号中的状态标签、否定关系及条件说明，不是一次业务操作的回执。
      const prose = clause.replace(/[“「『][^”」』]*[”」』]/g, '');
      const match = completed.exec(prose);
      if (match && !hypothetical) {
        const before = prose.slice(0, match.index);
        const after = prose.slice(match.index + match[0].length);
        const relevantBefore = before.split(/但是|但|不过|然而|实际上/).at(-1);
        const conceptual = /不代表|不等于|不是|不应该|不应|不能|并非|没有|未|如果|只有|假如|一旦/.test(relevantBefore) || /^(?:的|后|以后|之后|时|才能)/.test(after);
        const statusLabel = /状态标签|状态文案|按钮|列名|标签|文案/.test(prose) && !/当前|本次|这张|那张|你的|查到|查询结果|系统显示|实际/.test(prose);
        if (!conceptual && !statusLabel) return true;
      }
    }
  }
  return false;
}

/**
 * 核验模型基于工具事实生成的自然语言回复：
 * 1. 禁止声称已执行写操作、宣称未支持能力或编造系统配置；
 * 2. 若回复中提及业务单号（SL/PC/WT/IT/RT/TR/SC/PR/SR/RC/RF...），必须全部真实出现在本轮工具事实中。
 */
export function verifyFactGroundedReply(reply, facts = []) {
  const text = normalizeClaimText(reply);
  if (!text.trim()) return { ok: false, reason: 'EMPTY_REPLY' };
  const selfExecution = /(?:我(?:已(?:经)?|刚才|刚)|(?:已(?:经)?|刚才)(?:帮你|替你|为你)).{0,20}(?:取消|付款|发货|出库|审批|核销|收款|建单|创建|登记|更新|删除|修改)/;
  const unsupportedCapability = /(?:极序|本系统|小满)(?:目前|现在|已经|已)?(?:支持|可以|能够|具备).{0,20}(?:自动审批|自动付款|自动发货|取消订单|代为审批|代为付款|代为发货)/;
  const configurationClaim = /(?:当前|本系统|极序|生产环境).{0,12}(?:地址|版本|配置)(?:是|为|[:：])/;
  if ([selfExecution, unsupportedCapability, configurationClaim].some(p => p.test(text))) {
    return { ok: false, reason: 'UNVERIFIED_CLAIM' };
  }
  const factBlob = JSON.stringify(facts || []).toUpperCase();
  const docNos = [...text.matchAll(/\b(?:SL|PC|WT|IT|RT|TR|SC|PR|SR|RC|RF|SO|PO)[-_]?\d{6,}\b/gi)].map(m => m[0].toUpperCase());
  for (const no of docNos) {
    if (!factBlob.includes(no)) return { ok: false, reason: `UNGROUNDED_DOC_NO:${no}` };
  }
  if (!facts || facts.length === 0) {
    const numericBusiness = /(?:账户余额|应收余额|库存|现存(?:量)?|在库(?:数量)?|预占(?:量|库存)?|可用(?:量|库存)?|该客户欠|订单金额)(?:是|为|有|还剩|只有|显示)?\s*[:：=]?\s*[+-]?(?:\d|\.\d)/;
    if (numericBusiness.test(text)) return { ok: false, reason: 'UNGROUNDED_NUMBER' };
  }
  return { ok: true };
}
