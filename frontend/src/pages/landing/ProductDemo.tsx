import { useState, type KeyboardEvent } from "react";
import {
  ArrowUpRight,
  Check,
  ClipboardList,
  ReceiptText,
  RotateCcw,
  ShoppingCart,
  Warehouse,
} from "lucide-react";
import SystemBrand from "@/components/shared/SystemBrand";
import { productScenes } from "./product-content";

const icons = [ClipboardList, ShoppingCart, Warehouse, RotateCcw, ReceiptText];

export default function ProductDemo() {
  const [active, setActive] = useState(0);
  const scene = productScenes[active];

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    let next = index;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = (index + 1) % productScenes.length;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = (index + productScenes.length - 1) % productScenes.length;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = productScenes.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    setActive(next);
    document.getElementById(`preview-scene-${next}`)?.focus();
  }

  return (
    <div className="lp-stage-frame" aria-label="极序 Flow 业务工作台交互示意">
      <div className="lp-window-bar">
        <div className="lp-window-brand">
          <SystemBrand
            variant="lockup"
            boxClassName="size-6 rounded-[6px]"
            wordmarkClassName="h-[15px]"
          />
          <span className="lp-window-divider" aria-hidden="true" />
          <span className="lp-window-subtitle">企业工作台</span>
        </div>
        <div className="lp-window-meta">
          <span className="lp-live-dot" aria-hidden="true" />
          <span>华东一仓 · 示例数据</span>
        </div>
      </div>

      <div className="lp-workbench-grid">
        <div className="lp-scene-nav" role="tablist" aria-label="切换业务场景">
          {productScenes.map((item, index) => {
            const Icon = icons[index];
            const selected = active === index;
            return (
              <button
                key={item.name}
                type="button"
                id={`preview-scene-${index}`}
                role="tab"
                aria-selected={selected}
                aria-controls="preview-scene-panel"
                tabIndex={selected ? 0 : -1}
                className={selected ? "lp-scene-tab is-active" : "lp-scene-tab"}
                onClick={() => setActive(index)}
                onKeyDown={(event) => move(event, index)}
              >
                <span className="lp-scene-tab-icon" aria-hidden="true">
                  <Icon size={16} strokeWidth={1.9} />
                </span>
                <span className="lp-scene-tab-text">
                  <strong>{item.name}</strong>
                  <small>{item.tag}</small>
                </span>
              </button>
            );
          })}
        </div>

        <div
          id="preview-scene-panel"
          role="tabpanel"
          tabIndex={0}
          aria-labelledby={`preview-scene-${active}`}
          className="lp-scene-panel"
        >
          <div className="lp-scene-inner" key={scene.name}>
            <div className="lp-scene-head">
              <div>
                <span className="lp-scene-kicker">{scene.tag}</span>
                <h2>{scene.title}</h2>
                <p>{scene.description}</p>
              </div>
              <a
                className="lp-scene-enter"
                href={scene.route}
                aria-label={`进入系统查看${scene.name}`}
              >
                进入系统 <ArrowUpRight size={15} aria-hidden="true" />
              </a>
            </div>

            <div className="lp-table-wrap">
              <table className="lp-demo-table">
                <caption className="lp-sr-only">{scene.name}示例数据</caption>
                <thead>
                  <tr>
                    {scene.columns.map((column) => (
                      <th key={column} scope="col">
                        {column}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {scene.rows.map((row, rowIndex) => (
                    <tr key={rowIndex}>
                      {row.map((value, cellIndex) => (
                        <td
                          key={cellIndex}
                          className={
                            cellIndex === 0
                              ? "lp-cell-primary"
                              : cellIndex === 1
                                ? "lp-cell-num"
                                : undefined
                          }
                        >
                          {cellIndex === row.length - 1 ? (
                            <span className="lp-status-pill">{value}</span>
                          ) : (
                            value
                          )}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="lp-scene-foot">
              <div className="lp-scene-rule">
                <Check size={15} strokeWidth={2.4} aria-hidden="true" />
                <span>{scene.label}</span>
              </div>
              <p className="lp-scene-note">{scene.note}</p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
