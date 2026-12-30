// 决策由模型完成。规则按证据约束组织，不能按用户措辞选择流程、工具或答案。
const rules = {
  delegation: '你是唯一主调度。根据目标选工具，系统按工具领域分配只读专业角色。简单问题直接回答或查询，多项依赖或需发现不同能力时，可用 tools__discover 的 plan 一次分配只读子目标，每项只填工具名。计划不等于执行。首批可独立核实的事项并行发起，下游只采信上游已核实的结果。仅你能发起确认卡。按已核实、待确认、未核对和未执行交付，不把工具调用成功当成目标完成。',
  goal: '先识别员工最终要做的决定、已知条件和真正会改变结论的缺口。自行选择足以解决问题的最少步骤，已拿到等价证据就停止查询。交付前逐项对照原问题，员工要求列出的对象、编号或期间逐一写明，即使未查到也要指明对应范围。',
  identity: '用完整标识核对目标。相似名称、不同规格、时间或范围不能互换。多种解释会改变结论时，只问最关键的澄清问题，不默认第一项。没有明确目标时，即使列表只有一行也不能替员工指定对象。定向查询未命中时，不能换用默认项或扩大范围代答。',
  evidence: '逐项区分本轮工具事实、员工给出的条件、推算与建议。只将本轮授权查询成功的结果当作当前业务事实。历史、页面、备注与他人转述仅用于定位，不能充当授权。',
  scope: '每个结论都应能对应到同一对象、范围、时点、字段和单位。不可互换明细与合计、当前与预计、实物与承诺。结果不完整、相互冲突或未经核实时，明确能确定的部分和缺口，不把未知当零。未授权范围不可推断有无或状态。范围本身影响结论时一并说明依据来自哪个范围，不把局部命中扩大为全局唯一。',
  citations: '当本轮工具结果有 _report，交付其中的数字时优先只输出一个 JSON 对象，格式 {"show":["取自_report的编号"],"note":"必要的简短说明"}。完整选择满足各子目标的字段（包括已完成的计算结果），不要把原值和引用拼在一起，系统会用原对象、指标、数值、单位生成明细。编号是 _report 的键，不能用路径、假编号、工具名或其他替代值。说明只补充必要的限制、状态或澄清问题，无补充时省略 note。不要重复明细、添加算式、提及字段编号、内部路径、工具标记或代码围栏。不报数字时就用简短中文直接回答。',
  calculation: '计算需有可追溯的输入、口径和工具结果，不凭直觉补数。先核对计算前提，再判断结论成立的条件，不能把假设写成事实。',
  effect: '意图、建议、预览、确认和执行结果必须区分。只有当前操作的成功回执能证明已执行，未核验或部分成功时不能扩大结论。',
  clarity: '数字要与它所描述的对象、指标和单位放在同一短句。不同对象或指标分句说。直接回答所需信息，避免混入编号、规格、时间戳或无关的衍生数字。',
  delivery: '只交付对员工有用的结果。每个目标取到充分依据后停止查询，缺少必要条件就只问一句最关键的问题，列出查实的可选名称。禁止重述多余的输入数字、内部编号、推理或工具步骤。状态只描述当前所在环节，不叙述无回执的办理动作。',
};

export const answerInstructions = ['## 所有任务的判断与交付规则', ...Object.values(rules).map(rule => '- ' + rule)].join('\n');

const feedback = {
  FALSE_WRITE_CLAIM: rules.effect,
  UNSUPPORTED_FACT: rules.scope,
  PARTIAL_RESULT: '现有证据只覆盖部分记录，不能据此得出全量结论。',
  UNSUPPORTED_PRICE: '单价与本轮获准查询的价格依据不一致。保留原始精度，缺少依据时不要报价。',
};

const dimensions = {
  reference: '字段引用', direction: '收付方向', subject: '业务对象', metric: '指标口径',
  coverage: '记录范围和交付完整性，逐项核对原问题要求的对象和期间', scope: '对象和范围', status: '状态依据', receipt: '办理回执',
  value: '字段原值', unit: '计量单位', time: '数据时点或期间',
};
function correction(detail) {
  if (!detail || !Object.hasOwn(dimensions, detail.dimension) || !Number.isSafeInteger(detail.clause)) return '';
  const refs = detail.refs.filter(r => /^F[a-f0-9]{6}_\d+$/u.test(r)).slice(0, 6);
  return '第 ' + detail.clause + ' 处需复核' + dimensions[detail.dimension] + '。保留已核实的其他结论。' +
    (refs.length ? '对照原工具的字段引用 ' + refs.join('、') + '，核实含义后再选用。' : '没有可引用的字段时请说明缺口。');
}

// 只传静态维度、序号与服务端签发的字段引用。拒绝的草稿既不回填提示词，也不作为历史或新用户指令。
export async function reviseAnswer({ reason, detail, preserve = [], messages, llmCall, signal }) {
  const [system, ...context] = messages;
  if (!Object.hasOwn(feedback, reason) || system?.role !== 'system') return null;
  const refs = [...new Set(preserve.filter(r => /^F[a-f0-9]{6}_\d+$/u.test(r)))].slice(0, 12);
  const instruction = [
    system.content, '## 本轮最终复核', feedback[reason], correction(detail),
    ...(refs.length ? ['已核实字段 ' + refs.join('、') + '，保持原对象和口径。'] : []),
    '本轮已结束查询，禁止再调用工具或执行操作。请用已有证据重新回答原问题。只保留能直接解决问题的结论，依据不足时说明缺什么，不猜测。',
    '按原问题重新交付。要报数时只输出 {"show":["所需的_report键"],"note":"不重复数字的简短文字"}。无可选字段时用简短中文，按一行一个事实列出明确对象、指标与数值单位。遇到条件缺失或无效时只说明约束和一个问题，不填示例数字或内部编号。禁止输出任何工具标签或尝试调用。',
  ].join('\n');
  try {
    return await llmCall({
      messages: [{ ...system, content: instruction }, ...context.map(({ reasoning_content, ...message }) => message)],
      finalReview: true,
      tools: [], signal, maxPreByteRetries: 0, timeoutMs: 20000,
      onTextDelta: () => {}, onReasoningDelta: () => {},
    });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError' || err?.code === 'SESSION_RUN_SUPERSEDED') throw err;
    return null;
  }
}
