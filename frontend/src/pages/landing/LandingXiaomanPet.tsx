import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Download, X } from "lucide-react";
import xiaomanLogo from "@/assets/brand/xiaoman-logo.svg";
import { xiaomanDemos } from "./product-content";

/**
 * 宣传首页右侧贴边体验球：还原系统内可贴边半隐的小满伴侣手感，
 * 鼠标靠近自动滑出，点击原地展开快捷跳转 6 大场景或直接进入系统。
 */
export default function LandingXiaomanPet({
  activeScene,
  onPickScene,
  onGoDownload,
}: {
  activeScene: number
  onPickScene: (index: number) => void
  onGoDownload?: () => void
}) {
  const [open, setOpen] = useState(false);
  const [hovered, setHovered] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const orbRef = useRef<HTMLButtonElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const restoreFocusRef = useRef(false);

  function closePanel(restoreFocus = false) {
    restoreFocusRef.current = restoreFocus;
    setOpen(false);
  }

  useEffect(() => {
    if (open) {
      closeBtnRef.current?.focus();
    } else if (restoreFocusRef.current) {
      restoreFocusRef.current = false;
      orbRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        closePanel(true);
      }
    }
    function onPointerDown(event: MouseEvent) {
      if (panelRef.current && !panelRef.current.contains(event.target as Node)) {
        closePanel(false);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open]);

  return (
    <div
      ref={panelRef}
      className="lp-pet-dock"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
    >
      {open && (
        <div className="lp-pet-popover" role="dialog" aria-label="小满快捷体验面板">
          <div className="lp-pet-pop-head">
            <div className="lp-pet-pop-id">
              <img src={xiaomanLogo} alt="" aria-hidden="true" className="lp-pet-pop-logo" />
              <div>
                <strong>小满伴侣 · 贴边体验</strong>
                <span>系统内任意页面均可贴边随唤</span>
              </div>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              className="lp-pet-close"
              aria-label="收起小满面板"
              onClick={() => closePanel(true)}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>

          <div className="lp-pet-pop-body">
            <p className="lp-pet-pop-tip">点选下方任意场景，直接跳转到本页对应实景演示：</p>
            <div className="lp-pet-scene-list">
              {xiaomanDemos.map((item, index) => (
                <button
                  key={item.id}
                  type="button"
                  className={
                    index === activeScene ? "lp-pet-scene-btn is-active" : "lp-pet-scene-btn"
                  }
                  onClick={() => {
                    onPickScene(index);
                    closePanel(false);
                  }}
                >
                  <span>{item.tab}</span>
                  <small>{item.role}</small>
                </button>
              ))}
            </div>
          </div>

          <div className="lp-pet-pop-foot">
            <a className="lp-btn lp-btn-primary lp-btn-sm" href="#/assistant">
              打开系统小满 <ArrowUpRight size={14} aria-hidden="true" />
            </a>
            <a
              className="lp-btn lp-btn-outline lp-btn-sm"
              href="#download"
              onClick={(event) => {
                event.preventDefault();
                closePanel(false);
                if (onGoDownload) {
                  onGoDownload();
                } else {
                  document.getElementById("download")?.scrollIntoView({
                    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
                      ? "instant"
                      : "smooth",
                  });
                }
              }}
            >
              <Download size={14} aria-hidden="true" />
              下载端
            </a>
          </div>
        </div>
      )}

      <button
        ref={orbRef}
        type="button"
        className={open || hovered ? "lp-pet-orb is-revealed" : "lp-pet-orb"}
        aria-label={open ? "收起小满体验球" : "展开小满贴边体验球"}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <img src={xiaomanLogo} alt="小满" className="lp-pet-orb-img" />
      </button>
    </div>
  );
}
