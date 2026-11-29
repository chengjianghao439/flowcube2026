/** 面向官网的业务示意；所有数量与单据均为人工编写样例，不读取真实经营数据，不执行业务计算。 */

export interface ProductScene {
  name: string
  tag: string
  title: string
  description: string
  route: string
  columns: string[]
  rows: string[][]
  label: string
  note: string
}

export const productScenes: ProductScene[] = [
  {
    name: "销售占库",
    tag: "订单与供货",
    title: "接下订单时，知道货从哪里来。",
    description:
      "按商品与仓库占用数量，清晰区分已有现货与依赖采购到货的份额，避免超卖与口头承诺失真。",
    route: "#/sale",
    columns: ["订单商品", "订单数量", "供应构成", "履约状态"],
    rows: [
      ["缓冲铰链 · 全盖", "80 件", "现货 40 + 预计 40", "待到货上架"],
      ["隐藏式导轨 · 450mm", "40 套", "现货 40", "已有实物支撑"],
      ["上翻支撑 · 标准型", "20 套", "预计 20", "待到货上架"],
    ],
    label: "预计到货可以支撑占库，实物到位才能出库",
    note: "关联采购减量或取消时，系统自动核对已有销售占用。",
  },
  {
    name: "采购补货",
    tag: "计划与补库",
    title: "该补什么、补多少，先有依据。",
    description:
      "结合历史出库节奏、安全库存与采购在途生成补货建议，人工微调后一键转为采购订单。",
    route: "#/procurement",
    columns: ["计划商品", "建议采购", "调整后数量", "处理状态"],
    rows: [
      ["缓冲铰链 · 全盖", "240 件", "300 件", "待转采购"],
      ["隐藏式导轨 · 450mm", "120 套", "120 套", "已转采购"],
      ["上翻支撑 · 标准型", "80 套", "100 套", "待转采购"],
    ],
    label: "建议量可灵活微调，采购单保留完整来源",
    note: "保留生成时的需求与覆盖依据，转采购后继续跟踪收货与上架。",
  },
  {
    name: "仓库扫码",
    tag: "PDA 执行",
    title: "一张销售单，拆成可执行的扫码任务。",
    description:
      "批次拣货、分拣、复核、打包与出库逐步衔接，PDA 扫码执行，减少跑单、漏拣与发错。",
    route: "#/picking-waves",
    columns: ["仓库任务", "关联商品", "任务数量", "当前进度"],
    rows: [
      ["WT-示例-001", "缓冲铰链 · 全盖", "80 件", "拣货中"],
      ["WT-示例-002", "隐藏式导轨 · 450mm", "40 套", "待分拣"],
      ["WT-示例-003", "上翻支撑 · 标准型", "20 套", "待复核"],
    ],
    label: "拣哪批、放哪里、下一步做什么，PDA 一步一步指引",
    note: "商品与库存条码绑定，出库只核销本任务锁定的实物。",
  },
  {
    name: "退货质检",
    tag: "售后回流",
    title: "退回来的货，检清楚再回到库存。",
    description:
      "退货收货后区分合格、拒收与未检数量，合格部分按流程上架，坏件单独处置不混入良品。",
    route: "#/returns/sale",
    columns: ["退回商品", "收货数量", "质检分流", "后续处理"],
    rows: [
      ["缓冲铰链 · 全盖", "20 件", "合格 12 / 拒收 3 / 未检 5", "继续质检"],
      ["隐藏式导轨 · 450mm", "10 套", "合格 10 / 拒收 0 / 未检 0", "待上架"],
      ["上翻支撑 · 标准型", "4 套", "合格 4 / 拒收 0 / 未检 0", "已上架"],
    ],
    label: "每一部分退货数量都有明确去向",
    note: "退货关联往来账款冲减；收货完成不等于已经成为可售库存。",
  },
  {
    name: "往来账款",
    tag: "财务核销",
    title: "每笔货款看清来源，核销精确到分。",
    description:
      "现结与月结分开呈现，应收应付跟着业务单据自动生成，支持分期收付款核销与发票配额管理。",
    route: "#/payments/receivable",
    columns: ["往来类型", "关联单据", "对账与核销", "状态"],
    rows: [
      ["现结客户账款", "销售出库单 · 示例", "实收按单核销", "已结清"],
      ["月结客户对账", "月度汇总对账单", "按分核对差异", "待收款"],
      ["供应商应付", "采购入库结算单", "发票与付款联动", "部分付款"],
    ],
    label: "现结与月结互不混淆，每笔账款都能追到原单",
    note: "跨期补录与退款出账受期间审批保护，记账清晰可查。",
  },
];

export type XiaomanSceneKind =
  | "order-draft"
  | "habit-alert"
  | "knowledge"
  | "finance"
  | "fulfillment"
  | "analytics";

export interface XiaomanDemo {
  id: string
  kind: XiaomanSceneKind
  tab: string
  role: string
  triggerLabel: string
  summary: string
  userPrompt: string
  replyLead: string
  simulateLabel: string
  simulatedResult: string
  enterLabel: string
  route: string
  boundaryNote: string
}

export const xiaomanDemos: XiaomanDemo[] = [
  {
    id: "order-draft",
    kind: "order-draft",
    tab: "口语开单与占库",
    role: "销售 / 客服",
    triggerLabel: "业务员说",
    summary: "一句日常口语同时完成查现货、带出历史成交价、建草稿与试算占库。",
    userPrompt:
      "帮宏达建材开一单，全盖缓冲铰链 80 件、450 隐藏导轨 40 套，顺便看看华东一仓够不够发。",
    replyLead: "已按「华东一仓」核对可用库存，并自动带出宏达建材上次成交价：",
    simulateLabel: "模拟确认生成草稿",
    simulatedResult: "已模拟生成销售草稿 XS-示例-0829（金额 2,480.00 元），可继续试算占库。",
    enterLabel: "进入小满实操",
    route: "#/assistant",
    boundaryNote: "先核对库存再出预览卡片，草稿生成与占库均需人工点击确认后执行。",
  },
  {
    id: "habit-alert",
    kind: "habit-alert",
    tab: "做单实时提醒",
    role: "开单业务员 / 新人",
    triggerLabel: "人工开单页触发",
    summary: "新建或修改销售、采购单时，小满对照往来习惯与历史单价实时温和提醒，不阻断保存。",
    userPrompt: "业务员正在销售单页面录入「宏达建材 · 缓冲铰链 200 件 · 单价 4.20 元」",
    replyLead: "小满在单据旁温和提示两处差异，不影响正常保存与提交：",
    simulateLabel: "模拟采纳包装备注",
    simulatedResult: "已将「统一配带底座包装，发专车物流」写入本单备注，单据保持可保存状态。",
    enterLabel: "进入销售单查看",
    route: "#/sale",
    boundaryNote: "全公司共享往来习惯备注，新人接手老客户也能少发错、少报低价。",
  },
  {
    id: "knowledge-base",
    kind: "knowledge",
    tab: "知识库与简称速查",
    role: "全员 / 新员工",
    triggerLabel: "员工提问",
    summary: "按商品分类树沉淀规格、文档与行业简称，大分类规范自动向下覆盖子分类与商品。",
    userPrompt: "客户电话里说的「二段力大弯」对应哪款？一箱装多少只，售后质保怎么算？",
    replyLead: "已命中「行业简称映射」，并自动继承父类「五金铰链」售后规则：",
    simulateLabel: "模拟展开原文条款",
    simulatedResult: "已定位出处：《五金铰链产品手册 · 第 3 节》——质保 3 年，凭库存批次条码核验退换。",
    enterLabel: "打开知识库",
    route: "#/knowledge",
    boundaryNote: "支持在线维护及 PDF / Word / Excel / Markdown 导入，纠错审核后全员生效。",
  },
  {
    id: "finance-settle",
    kind: "finance",
    tab: "查欠款与收款核销",
    role: "财务 / 销售内勤",
    triggerLabel: "财务指令",
    summary: "按单或按月结对账单查清欠款余额，分两步完成收款登记与按分核销。",
    userPrompt: "查一下宏达建材还欠多少钱，把刚到账的 36,000 元对公转账核销到 11 月对账单。",
    replyLead: "已核对宏达建材往来账款，核销前后余额变化如下（需两步独立确认）：",
    simulateLabel: "模拟登记并核销",
    simulatedResult: "已模拟登记收款 36,000.00 元，11 月月结对账单余额由 36,000.00 元清零至 0.00 元。",
    enterLabel: "查看客户往来",
    route: "#/payments/receivable",
    boundaryNote: "收款登记与账款核销分开二次确认；涉及已结账期间的补录自动走审批流程。",
  },
  {
    id: "fulfillment-replenish",
    kind: "fulfillment",
    tab: "订单卡点与补货",
    role: "仓库主管 / 采购",
    triggerLabel: "主管追单",
    summary: "直接查清一张订单卡在哪个仓库环节，并同步带出关联畅销品的低库存补货建议。",
    userPrompt: "查一下宏达建材那单 XS-20261128-015 卡在哪了？顺便看一仓哪些货该补。",
    replyLead: "已核对原销售单与仓库执行任务，当前卡点与关联补货建议一目了然：",
    simulateLabel: "模拟生成补货建议",
    simulatedResult: "已模拟将「缓冲铰链 · 全盖 300 件」加入待确认采购计划，原销售单进度同步定位。",
    enterLabel: "查看采购计划",
    route: "#/procurement",
    boundaryNote: "卡点排查与原单跳转严格校验岗位与仓库访问范围，不泄露他仓数据。",
  },
  {
    id: "analytics-export",
    kind: "analytics",
    tab: "经营分析与导出",
    role: "老板 / 管理者",
    triggerLabel: "老板查数",
    summary: "不用翻多张报表，口语直查销售额、毛利率、进价趋势与滞销库存，支持一键导出。",
    userPrompt: "给我看近三个月客户销售额和整体毛利率，顺便导出存放超过 90 天的滞销清单。",
    replyLead: "已按近三个月已出库数据汇总经营简报，并备好滞销商品明细表：",
    simulateLabel: "模拟导出明细表",
    simulatedResult: "已模拟生成《90天以上滞销库存明细_示例.xlsx》（含 19 款商品、库存成本与库位）。",
    enterLabel: "查看存放时长报表",
    route: "#/reports/inventory-aging",
    boundaryNote: "统计口径与系统正式报表完全一致，不编造估算数字，可随时回明细表核对。",
  },
];

export const xiaomanPillars = [
  {
    title: "任意页面，贴边即唤",
    description:
      "除独立小满工作区外，任意业务页右侧都有可拖动小满圆球：收起时贴边半隐，鼠标靠近滑出，点击原地展开快捷对话（您现在就可以试试本页右侧的小满圆球）。",
  },
  {
    title: "越用越懂您的生意",
    description:
      "商品分类知识库、行业简称映射与全公司共享的客户/供应商习惯备注持续沉淀；员工在对话中的纠错经审核后全员生效，经验不再随人员流动流失。",
  },
  {
    title: "严守权限，写入必确认",
    description:
      "小满只走系统正式业务接口，严格遵循当前账号的岗位权限与仓库范围；查数秒答，但任何建草稿、占库、收款或核销动作一律先出预览卡、人工确认才执行。",
  },
];

export const flowStages = [
  {
    step: "01",
    title: "接单占库",
    summary: "销售开单核对历史成交价与客户授信，确认即锁库存，区分现货与预计到货。",
  },
  {
    step: "02",
    title: "计划补货",
    summary: "缺口自动汇总进采购计划，确认转采购单，持续追踪供应商交期与到货进度。",
  },
  {
    step: "03",
    title: "扫码入库",
    summary: "PDA 扫码收货并生成库存条码，完成质检与上架后才计入可售实物库存。",
  },
  {
    step: "04",
    title: "批次出库",
    summary: "同区订单合并为拣货批次，PDA 引导拣货、分拣、复核打包并关联物流运单。",
  },
  {
    step: "05",
    title: "核销对账",
    summary: "出库与收货自动衔接应收应付，现结与月结分开对账，核销精确到分。",
  },
];

export const compareRows = [
  {
    topic: "库存账实",
    before: "记在表格和聊天记录里，月底盘点总是差一截",
    after: "每笔进出绑定库存条码，仓库与办公室共用一本账",
  },
  {
    topic: "客户习惯与报价",
    before: "历史价与特殊打包要求散在微信里，换人就出错",
    after: "开单直接显示历史成交价，小满实时提醒往来习惯与低价波动",
  },
  {
    topic: "拣货发货",
    before: "一张单跑一趟货架，靠老员工记货位、易发错",
    after: "批次合并一趟拣齐，PDA 扫码复核，新人也能按指引出库",
  },
  {
    topic: "往来对账与查数",
    before: "月底停工翻单据，老板查库存与欠款要层层转问",
    after: "应收应付按分核销，桌面端、网页版与小满随时直查",
  },
];

export const capabilityGroups = [
  {
    title: "小满与知识库",
    tag: "智能协同",
    description:
      "内置业务伙伴小满，覆盖查库、口语开单草稿、做单习惯提醒、经营简报与商品分类知识库。",
    route: "#/assistant",
    link: "打开小满",
  },
  {
    title: "采购与补货",
    tag: "供应链",
    description:
      "补货建议与采购计划衔接采购订单、收货任务、采购退货与供应商结算。",
    route: "#/procurement",
    link: "采购计划",
  },
  {
    title: "销售与授信",
    tag: "订单履约",
    description:
      "分仓占库、历史成交价参考、分批发货与客户授信检查，支持超额放行审批。",
    route: "#/sale",
    link: "销售订单",
  },
  {
    title: "仓储与条码追溯",
    tag: "WMS 执行",
    description:
      "多仓多库位、批次拣货、分拣复核、调拨与条码打印，按商品随时追溯来源与操作人。",
    route: "#/inventory/trace",
    link: "库存追溯",
  },
  {
    title: "盘点与库存健康",
    tag: "库存治理",
    description:
      "ABC 分类、分批盘点、存放时长与滞销分析，既盯准当前账实，也及时发现积压。",
    route: "#/reports/inventory-aging",
    link: "存放时长",
  },
  {
    title: "往来账款与财务",
    tag: "业财一体",
    description:
      "现结与月结应收应付、收付款核销、费用报销、员工工资与发票管理，权限按岗隔离。",
    route: "#/payments/receivable",
    link: "客户往来",
  },
];

export const faqItems = [
  {
    question: "小满会不会越权查看数据，或未经允许直接改动单据？",
    answer:
      "不会。小满严格遵循当前登录账号的岗位权限与仓库访问范围，无权查看的数据不会返回；所有会写入或变更业务状态的动作，都会先生成清晰的预览卡片，必须经员工人工确认后才执行。",
  },
  {
    question: "小满能用哪些资料来回答业务和产品问题？",
    answer:
      "小满同时连通系统实时业务数据（库存、订单、历史成交价、往来账款与仓库进度）和企业自维护的「商品与业务知识库」（按商品分类树上传 PDF / Word / Excel / Markdown 文档、行业简称映射及全公司共享的客户与供应商习惯备注）。",
  },
  {
    question: "对电脑、浏览器和仓库设备有什么要求？",
    answer:
      "桌面端支持 Windows 10 及以上系统，装好即可连接本地热敏条码打印机与普通纸张打印机；网页版使用 Chrome、Edge 等主流浏览器打开即可；仓库 PDA 支持主流 Android 扫码手持终端。",
  },
  {
    question: "桌面端、PDA 和浏览器网页版的数据是同一份吗？",
    answer:
      "是同一套系统、同一份实时数据。办公室在桌面端确认的销售单，仓库 PDA 立刻收到拣货任务；仓库扫码收货上架或复核出库后，办公室的库存与往来账款同步更新。",
  },
  {
    question: "后续版本如何升级，如何了解部署与收费方式？",
    answer:
      "桌面端支持自动检测新版本并提示更新，PDA 与网页端同步发版并保留全部历史数据。部署方式与费用按企业仓库规模与使用方式沟通确认，欢迎直接致电 157 0117 8441 交流。",
  },
];
