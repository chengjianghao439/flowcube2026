// 仅核对答复中有没有冒称本轮已办理。这里不解析用户请求，不选择或授权工具。
// 保留原办理动词及预览例外。单据也可能在动作之前，或者直接写成“提交成功”。
const originalWrite = /(?:我(?:刚才|刚)|(?<!是否|如果|若)已(?:经)?)(?:(?:帮|替|为)[您你])?\s*(?:成功)?(?:创建|新建|生成|登记|保存|核销|退款|审批通过|提交审批|下发|占库|预占|发货|出库|取消订单|删除)(?!了?(?:预览|确认卡|待确认))/gu;
const document = /(?:(?:调拨|采购|销售)(?:草稿|(?:订单|单)(?:草稿)?)|订单|单据)/u.source;
const completed = /(?:我)?(?:刚才?|已(?:经)?)(?:(?:帮|替|为|给)[您你])?\s*(?:成功)?/u.source;
// 资金动作和单据动作共用回执要求，条件、转述和原单状态仍按下方统一的限定语规则判定。
const funds = /(?:收款|付款|入账|记账|转账|汇款|扣款|到账)/u.source;
const fundsWrite = new RegExp(completed + funds + '(?!金额|合计|总额|明细|记录)|' + funds + '(?:成功|完成|完毕)', 'gu');
const verb = /(?:提交|创建|保存|生成|建好)/u.source;
const result = /(?:提交|创建|保存|生成|建)(?:成功|好了?|了)/u.source;
const boundary = /(?=$|[\s，。！？、,.!?：:；;*）】”’"'」』])/u.source;
const namedPreview = new RegExp('^(?:' + document + '|盘点任务)预览' + boundary, 'u');
const personalSubmission = new RegExp(/(?:(?=我)|(?<!\p{Script=Han}))/u.source + completed + '提交(?:成功|好)?了?' + boundary, 'gu');
const documentWrite = new RegExp(
  '(?:' + document + '\\s*(?:' + completed + verb + '(?:成功|好)?了?|' + result + '了?)'
  + '|' + completed + verb + '了?(?:该|[这那一][张个份笔])?\\s*' + document + ')' + boundary, 'gu',
);

// 只跳过有出处或用于解释状态的引语。单独给成功表述加引号不构成依据。
const quoted = /“[^”\n]{1,192}”|‘[^’\n]{1,192}’|「[^」\n]{1,192}」|『[^』\n]{1,192}』|"[^"\n]{1,192}"|'[^'\n]{1,192}'/gu;
const attribution = /(?:原话|原文|引用|转述|示例|例句|状态(?:是|为)|(?:你|您|用户|对方|客户|员工|同事|组长|[\p{Script=Han}]{1,4}员)[^，,。！？；;\n]{0,10}(?:说|表示|反馈|回复|写)了?)(?:的是|是|为)?\s*[:：]?\s*$/u;
const explanation = /^(?:这(?:句话|条提示))?(?:只|就)?(?:指|说明|描述|表示|说的是|不(?:表示|代表|等于)|是(?:什么|[^，,。！？；;\n]{0,12}(?:原话|原文|示例|例句|意思|状态|名称|文案|层面|步骤|描述))|和[“「][^”」]{1,16}[”」]是两个步骤)/u;

function withoutReportedQuotes(text) {
  return text.replace(quoted, (value, start) => {
    const left = text.slice(Math.max(0, start - 48), start);
    const right = text.slice(start + value.length, start + value.length + 48).trimStart();
    return attribution.test(left) || explanation.test(right) ? '「引述」' : value;
  });
}

function isQualified(text, match) {
  const before = text.slice(Math.max(0, match.index - 64), match.index).split(/[，,。！？!?；;\n]/u).at(-1);
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 24);
  if (match[0].endsWith('生成') && namedPreview.test(after)) return true;
  if (/^\s*[?？]/u.test(after) || attribution.test(before)) return true;
  if (/^\s*(?:先)?等(?:到)?[^但却而则且]{0,20}$/u.test(before) && /^(?:，|,)\s*再/u.test(after)) return true;
  // 条件或否定只约束同一分句。前句引述或假设不能掩盖后一句实际办理声明。
  return /(?:如果|假设|假如|倘若|若|一旦|要是|是否|能否|并非|(?:不能|尚未|无法)(?:确认|确定)|不代表|不表示|不等于|请核实|别急着说)[^但却而则且]{0,20}$/u.test(before)
    || /历史\s*$/u.test(before);
}

export function claimsUnverifiedWrite(text) {
  const statement = withoutReportedQuotes(text);
  for (const pattern of [originalWrite, documentWrite, personalSubmission, fundsWrite]) {
    for (const match of statement.matchAll(pattern)) {
      if (!isQualified(statement, match)) return true;
    }
  }
  return false;
}

// 暂存可能包含办理结果的分片。引号内的句号不能先于引号外的来源或解释单独判断。
export function streamablePrefix(text) {
  const start = Math.max(...['。', '！', '？', '\n'].map(ch => text.lastIndexOf(ch))) + 1;
  if (start && /[“‘「『"'][^”’」』"'\n]{0,192}$/u.test(text.slice(Math.max(0, start - 193), start))) return 0;
  const candidate = text.slice(start).search(/[我已刚“‘「『"']|创(?=建|$)|提(?=交|$)|生(?=成|$)|保(?=存|$)|建(?=好|了|成|$)/u);
  return candidate >= 0 ? start + candidate : text.length;
}
