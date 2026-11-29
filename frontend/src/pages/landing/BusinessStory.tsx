import { useState } from "react";
import {
  ArrowRight,
  Check,
  PackageCheck,
  ScanLine,
  ShoppingCart,
} from "lucide-react";

const steps = [
  {
    name: "销售占库",
    icon: ShoppingCart,
    title: "接下订单，也看清供应。",
    description:
      "80 件订单，40 件现货，40 件依赖采购到货。销售知道能承诺什么，采购知道要补齐什么。",
    stock: 40,
    expected: 40,
    status: "等待采购到货",
    note: "预计供应可用于占库；实物到位才能出库。",
  },
  {
    name: "收货待上架",
    icon: ScanLine,
    title: "货到了，按步骤接进来。",
    description:
      "PDA 扫码收货，记录库存条码与来源。新到的 40 件仍需上架，收货完成不等于已经可以发走。",
    stock: 40,
    expected: 40,
    status: "等待上架完成",
    note: "待上架的货物，仍未计入可出库实物。",
  },
  {
    name: "上架完成",
    icon: PackageCheck,
    title: "实物到位，继续履约。",
    description:
      "采购供应完成兑现，80 件订单都有实物支撑。仓库按任务继续拣货、复核和出库。",
    stock: 80,
    expected: 0,
    status: "已有实物支撑",
    note: "上架兑现预计供应，不重复增加销售预占。",
  },
];

export default function BusinessStory() {
  const [active, setActive] = useState(0);
  const step = steps[active];

  return (
    <div className="lp-story" data-reveal>
      <div className="lp-story-copy">
        <span className="lp-story-tag">供货状态演进</span>
        <h3>
          销售的承诺，采购接得住；
          <br />
          仓库的动作，账上看得清。
        </h3>
        <p className="lp-story-intro">
          点击切换三个真实节点，看一张 80 件订单如何从「半现货 + 半在途」平稳走到「实物齐套出库」。
        </p>

        <div className="lp-story-steps" role="group" aria-label="查看供货阶段">
          {steps.map((item, index) => {
            const Icon = item.icon;
            const current = index === active;
            return (
              <button
                key={item.name}
                type="button"
                className={current ? "lp-story-btn is-active" : "lp-story-btn"}
                aria-pressed={current}
                onClick={() => setActive(index)}
              >
                <span className="lp-story-num">0{index + 1}</span>
                <Icon size={17} strokeWidth={1.9} aria-hidden="true" />
                <span className="lp-story-btn-label">{item.name}</span>
                <ArrowRight size={15} className="lp-story-arrow" aria-hidden="true" />
              </button>
            );
          })}
        </div>
      </div>

      <div className="lp-story-visual" aria-live="polite">
        <div className="lp-story-visual-head">
          <span>销售订单 · 供货追踪</span>
          <span className="lp-story-pill">{step.status}</span>
        </div>

        <div className="lp-story-order">
          <div className="lp-story-parcel" aria-hidden="true">
            <PackageCheck size={28} strokeWidth={1.6} />
          </div>
          <div className="lp-story-product">
            <span>缓冲铰链 · 全盖</span>
            <strong>
              80 <small>件</small>
            </strong>
          </div>
          <div className="lp-story-warehouse">华东一仓</div>
        </div>

        <div className="lp-supply-block">
          <div className="lp-supply-labels">
            <span>
              <i className="lp-swatch lp-swatch-solid" aria-hidden="true" />
              实物支撑 <b>{step.stock} 件</b>
            </span>
            <span>
              <i className="lp-swatch lp-swatch-expected" aria-hidden="true" />
              待兑现采购 <b>{step.expected} 件</b>
            </span>
          </div>
          <div
            className="lp-supply-bar"
            role="img"
            aria-label={`实物支撑 ${step.stock} 件，待兑现采购 ${step.expected} 件`}
          >
            <span
              className="lp-bar-solid"
              style={{ width: `${(step.stock / 80) * 100}%` }}
            />
            <span
              className="lp-bar-expected"
              style={{ width: `${(step.expected / 80) * 100}%` }}
            />
          </div>
        </div>

        <div className="lp-story-explanation" key={active}>
          <h4>{step.title}</h4>
          <p>{step.description}</p>
          <div className="lp-story-check">
            <Check size={15} strokeWidth={2.4} aria-hidden="true" />
            <span>{step.note}</span>
          </div>
        </div>

        <p className="lp-story-footnote">固定业务示例：假设期间没有其他库存变动。</p>
      </div>
    </div>
  );
}
