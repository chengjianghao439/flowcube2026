import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  BarChart3,
  BookOpen,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  FileSpreadsheet,
  MessageSquare,
  RotateCcw,
  Route,
  ShieldCheck,
  Sparkles,
  Wallet,
} from "lucide-react";
import xiaomanLogo from "@/assets/brand/xiaoman-logo.svg";
import { xiaomanDemos, xiaomanPillars, type XiaomanDemo } from "./product-content";

const tabIcons = [MessageSquare, Sparkles, BookOpen, Wallet, Route, BarChart3];

function SceneCardBody({ demo }: { demo: XiaomanDemo }) {
  if (demo.kind === "order-draft") {
    return (
      <div className="lp-xm-card">
        <div className="lp-xm-card-head">
          <strong>
            <ClipboardCheck size={15} aria-hidden="true" />
            销售草稿与占库预览
          </strong>
          <span className="lp-tag-blue">待人工确认</span>
        </div>
        <div className="lp-xm-draft-meta">
          <span>客户：<b>宏达建材</b></span>
          <span>发货仓：<b>华东一仓</b></span>
          <span>价格依据：<b>上次成交价</b></span>
        </div>
        <div className="lp-xm-draft-items">
          <div className="lp-xm-draft-row">
            <div>
              <b>缓冲铰链 · 全盖</b>
              <small>现货 40 件 + 采购预计 40 件</small>
            </div>
            <span className="lp-num">80 件</span>
            <span className="lp-pill-soft-warn">部分待到货</span>
          </div>
          <div className="lp-xm-draft-row">
            <div>
              <b>隐藏式导轨 · 450mm</b>
              <small>华东一仓现货充足，可直接锁定</small>
            </div>
            <span className="lp-num">40 套</span>
            <span className="lp-pill-soft-ok">现货齐套</span>
          </div>
        </div>
      </div>
    );
  }

  if (demo.kind === "habit-alert") {
    return (
      <div className="lp-xm-habit-scene">
        <div className="lp-xm-form-snippet">
          <div className="lp-xm-form-head">
            <span>新建销售订单 · 正在录入</span>
            <span className="lp-pill-soft-ok">可随时保存</span>
          </div>
          <div className="lp-xm-form-fields">
            <div>
              <span>客户</span>
              <b>宏达建材</b>
            </div>
            <div>
              <span>商品</span>
              <b>缓冲铰链 · 全盖</b>
            </div>
            <div>
              <span>数量</span>
              <b className="lp-num">200 件</b>
            </div>
            <div>
              <span>录入单价</span>
              <b className="lp-num lp-text-warn">¥4.20</b>
            </div>
          </div>
        </div>

        <div className="lp-xm-alert-card">
          <div className="lp-xm-alert-head">
            <AlertTriangle size={15} aria-hidden="true" />
            <strong>小满做单提醒 · 发现 2 处习惯差异</strong>
          </div>
          <ul className="lp-xm-alert-list">
            <li>
              <b>往来习惯备注：</b>该客户要求铰链统一配带底座包装，发固定专车物流。
            </li>
            <li>
              <b>历史单价参考：</b>近三次成交均价 <span className="lp-num">¥4.78</span>，本次偏低 <span className="lp-num">12%</span>，请确认是否特批。
            </li>
          </ul>
        </div>
      </div>
    );
  }

  if (demo.kind === "knowledge") {
    return (
      <div className="lp-xm-card">
        <div className="lp-xm-card-head">
          <strong>
            <BookOpen size={15} aria-hidden="true" />
            知识库命中 · 行业简称与分类继承
          </strong>
          <span className="lp-tag-blue">有据可查</span>
        </div>
        <div className="lp-xm-kb-chain" aria-label="知识库映射路径">
          <span>口语「二段力大弯」</span>
          <ArrowRight size={13} aria-hidden="true" />
          <b>缓冲铰链 · 大弯（二段力阻尼款）</b>
        </div>
        <dl className="lp-xm-card-rows">
          <div>
            <dt>规格与装箱</dt>
            <dd>200 只 / 箱，适配 16–22mm 门板厚度</dd>
          </div>
          <div className="is-highlight">
            <dt>继承父类规范</dt>
            <dd>五金铰链大类通用：质保 3 年，凭批次库存条码核验退换</dd>
          </div>
          <div>
            <dt>资料来源</dt>
            <dd>《五金铰链产品手册.pdf》 · 全员可读</dd>
          </div>
        </dl>
      </div>
    );
  }

  if (demo.kind === "finance") {
    return (
      <div className="lp-xm-card">
        <div className="lp-xm-card-head">
          <strong>
            <Wallet size={15} aria-hidden="true" />
            收款登记与月结核销对照
          </strong>
          <span className="lp-tag-blue">两步独立确认</span>
        </div>
        <div className="lp-xm-compare-strip">
          <div>
            <span>11 月月结对账单 · 核销前</span>
            <strong className="lp-num">¥36,000.00</strong>
          </div>
          <ArrowRight size={16} className="lp-xm-compare-arrow" aria-hidden="true" />
          <div className="is-after">
            <span>本次核销后预计余额</span>
            <strong className="lp-num">¥0.00</strong>
          </div>
        </div>
        <dl className="lp-xm-card-rows">
          <div>
            <dt>入账资金账户</dt>
            <dd>工商银行基本户 · 实收 36,000.00 元</dd>
          </div>
          <div>
            <dt>现结其余未清</dt>
            <dd>另有一笔现结销售单余额 4,800.00 元（本次不动用）</dd>
          </div>
        </dl>
      </div>
    );
  }

  if (demo.kind === "fulfillment") {
    return (
      <div className="lp-xm-card">
        <div className="lp-xm-card-head">
          <strong>
            <Route size={15} aria-hidden="true" />
            销售单 XS-20261128-015 · 作业进度
          </strong>
          <span className="lp-pill-soft-warn">卡在复核打包</span>
        </div>
        <ol className="lp-xm-timeline">
          <li className="is-done">
            <span className="lp-xm-tl-dot"><Check size={11} strokeWidth={3} aria-hidden="true" /></span>
            <b>销售占库</b>
            <small>80 件已锁</small>
          </li>
          <li className="is-done">
            <span className="lp-xm-tl-dot"><Check size={11} strokeWidth={3} aria-hidden="true" /></span>
            <b>批次拣货</b>
            <small>已完成</small>
          </li>
          <li className="is-stuck">
            <span className="lp-xm-tl-dot"><Clock size={11} strokeWidth={2.6} aria-hidden="true" /></span>
            <b>复核打包</b>
            <small>等待 3 小时</small>
          </li>
          <li>
            <span className="lp-xm-tl-dot" />
            <b>扫码出库</b>
            <small>待执行</small>
          </li>
        </ol>
        <div className="lp-xm-replenish-tip">
          <span>关联补货提醒</span>
          <p>华东一仓「缓冲铰链 · 全盖」已低于安全库存，建议补采 <b>300 件</b>。</p>
        </div>
      </div>
    );
  }

  return (
    <div className="lp-xm-card">
      <div className="lp-xm-card-head">
        <strong>
          <BarChart3 size={15} aria-hidden="true" />
          近三月经营简报与滞销分析
        </strong>
        <span className="lp-tag-blue">支持一键导出</span>
      </div>
      <div className="lp-xm-kpi-row">
        <div>
          <span>已出库订单</span>
          <strong className="lp-num">418 单</strong>
        </div>
        <div>
          <span>出库销售额</span>
          <strong className="lp-num">186.42 万</strong>
        </div>
        <div>
          <span>综合毛利率</span>
          <strong className="lp-num lp-text-ok">24.6%</strong>
        </div>
      </div>
      <div className="lp-xm-bars">
        <div className="lp-xm-bar-row">
          <span>宏达建材</span>
          <div className="lp-xm-bar-track"><i style={{ width: "84%" }} /></div>
          <b className="lp-num">42.6 万</b>
        </div>
        <div className="lp-xm-bar-row">
          <span>锦程家居</span>
          <div className="lp-xm-bar-track"><i style={{ width: "61%" }} /></div>
          <b className="lp-num">31.2 万</b>
        </div>
        <div className="lp-xm-bar-row">
          <span>90 天以上滞销</span>
          <div className="lp-xm-bar-track is-warn"><i style={{ width: "28%" }} /></div>
          <b className="lp-num">19 款 · 14.85 万</b>
        </div>
      </div>
    </div>
  );
}

export default function XiaomanShowcase({
  activeIndex,
  onSelectIndex,
}: {
  activeIndex: number
  onSelectIndex: (index: number) => void
}) {
  const [simulatedId, setSimulatedId] = useState<string | null>(null);
  const didMountRef = useRef(false);
  const demo = xiaomanDemos[activeIndex] ?? xiaomanDemos[0];
  const isSimulated = simulatedId === demo.id;

  useEffect(() => {
    if (!didMountRef.current) {
      didMountRef.current = true;
      return;
    }
    const tabEl = document.getElementById(`xm-tab-${demo.id}`);
    const navEl = tabEl?.parentElement;
    if (!tabEl || !navEl || navEl.scrollWidth <= navEl.clientWidth) return;
    tabEl.scrollIntoView?.({
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
      inline: "center",
      block: "nearest",
    });
  }, [demo.id]);

  function select(index: number) {
    setSimulatedId(null);
    onSelectIndex(index);
  }

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % xiaomanDemos.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index + xiaomanDemos.length - 1) % xiaomanDemos.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = xiaomanDemos.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    select(next);
    document.getElementById(`xm-tab-${xiaomanDemos[next].id}`)?.focus();
  }

  return (
    <section className="lp-xm-hero-stage" id="xiaoman" aria-labelledby="xiaoman-title">
      <div className="lp-container">
        <div className="lp-xm-shell">
          {/* ── 浅色顶栏：小满身份与直达入口 ── */}
          <div className="lp-xm-shell-bar">
            <div className="lp-xm-shell-id">
              <img src={xiaomanLogo} alt="小满" className="lp-xm-shell-logo" />
              <div>
                <h2 id="xiaoman-title">小满 · 懂您仓库与账款的业务伙伴</h2>
                <p>登录系统即进入小满工作区，覆盖销售、采购、仓储、财务与老板查数六大高频场景。</p>
              </div>
            </div>
            <div className="lp-xm-shell-links">
              <a className="lp-btn lp-btn-primary" href="#/assistant">
                打开小满工作区 <ArrowUpRight size={15} aria-hidden="true" />
              </a>
              <a className="lp-btn lp-btn-outline" href="#/knowledge">
                查看知识库
              </a>
            </div>
          </div>

          {/* ── 移动端场景滑动计数指示 ── */}
          <div className="lp-xm-mobile-hint">
            <span>
              当前场景 <b className="lp-num">{activeIndex + 1} / {xiaomanDemos.length}</b> · {demo.tab}
            </span>
            <small>左右滑动切换全部 6 个场景</small>
          </div>

          {/* ── 主体：左 6 大场景切换 + 右柔和浅蓝灰实景画布 ── */}
          <div className="lp-xm-main">
            <div className="lp-xm-nav-wrap">
              <div className="lp-xm-nav" role="tablist" aria-label="切换小满六大业务场景">
                {xiaomanDemos.map((item, index) => {
                  const Icon = tabIcons[index];
                  const selected = index === activeIndex;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      role="tab"
                      id={`xm-tab-${item.id}`}
                      aria-selected={selected}
                      aria-controls="xm-panel"
                      tabIndex={selected ? 0 : -1}
                      className={selected ? "lp-xm-nav-item is-active" : "lp-xm-nav-item"}
                      onClick={() => select(index)}
                      onKeyDown={(event) => move(event, index)}
                    >
                      <span className="lp-xm-nav-icon" aria-hidden="true">
                        <Icon size={17} strokeWidth={1.9} />
                      </span>
                      <span className="lp-xm-nav-copy">
                        <span className="lp-xm-nav-top">
                          <strong>{item.tab}</strong>
                          <em>{item.role}</em>
                        </span>
                        <small>{item.summary}</small>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div
              id="xm-panel"
              role="tabpanel"
              tabIndex={0}
              aria-labelledby={`xm-tab-${demo.id}`}
              className="lp-xm-stage"
            >
              <div className="lp-xm-stage-head">
                <div className="lp-xm-stage-id">
                  <img src={xiaomanLogo} alt="" aria-hidden="true" className="lp-xm-avatar" />
                  <div>
                    <strong>小满 · {demo.tab}</strong>
                    <span>适用岗位：{demo.role} · 交互示例</span>
                  </div>
                </div>
                <span className="lp-xm-pill">在线协同</span>
              </div>

              <div className="lp-xm-thread" key={demo.id}>
                <div className="lp-xm-bubble-user">
                  <span className="lp-xm-role">{demo.triggerLabel}</span>
                  <p>{demo.userPrompt}</p>
                </div>

                <div className="lp-xm-bubble-bot">
                  <p className="lp-xm-reply-lead">{demo.replyLead}</p>

                  <SceneCardBody demo={demo} />

                  <div className="lp-xm-sim-bar">
                    {isSimulated ? (
                      <div className="lp-xm-sim-done" role="status">
                        <CheckCircle2 size={16} aria-hidden="true" />
                        <span>{demo.simulatedResult}</span>
                        <button
                          type="button"
                          className="lp-xm-sim-reset"
                          onClick={() => setSimulatedId(null)}
                        >
                          <RotateCcw size={13} aria-hidden="true" />
                          重看
                        </button>
                      </div>
                    ) : (
                      <div className="lp-xm-sim-actions">
                        <button
                          type="button"
                          className="lp-btn lp-btn-primary lp-btn-sm"
                          onClick={() => setSimulatedId(demo.id)}
                        >
                          {demo.kind === "analytics" ? (
                            <FileSpreadsheet size={14} aria-hidden="true" />
                          ) : (
                            <CheckCircle2 size={14} aria-hidden="true" />
                          )}
                          {demo.simulateLabel}
                        </button>
                        <a className="lp-btn lp-btn-outline lp-btn-sm" href={demo.route}>
                          {demo.enterLabel} <ArrowUpRight size={14} aria-hidden="true" />
                        </a>
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="lp-xm-boundary">
                <ShieldCheck size={15} aria-hidden="true" />
                <span>{demo.boundaryNote}</span>
              </div>
            </div>
          </div>

          {/* ── 底栏：三大护航机制 ── */}
          <div className="lp-xm-pillars" data-reveal>
            {xiaomanPillars.map((pillar, index) => (
              <div className="lp-xm-pillar" key={pillar.title}>
                <span className="lp-xm-pillar-num">0{index + 1}</span>
                <h3>{pillar.title}</h3>
                <p>{pillar.description}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
