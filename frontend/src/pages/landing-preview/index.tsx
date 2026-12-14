/** 极序 Flow 官网宣传首页：新版深蓝品牌视觉、小满业务伙伴专场与三端公开下载。 */
import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { ArrowRight, ArrowUpRight, Download, Menu, Monitor, Phone, Smartphone, Globe, X } from "lucide-react";
import SystemBrand from "@/components/shared/SystemBrand";
import { landingUpdates } from "../landing/updates";
import ProductDemo from "../landing/ProductDemo";
import XiaomanShowcase from "../landing/XiaomanShowcase";
import LandingXiaomanPet from "../landing/LandingXiaomanPet";
import BusinessStory from "../landing/BusinessStory";
import { capabilityGroups, compareRows, faqItems, flowStages } from "../landing/product-content";
import { installLandingMotion } from "../landing/motion";
import "../landing/landing.css";

type Desktop = { version?: string; url?: string } | null;

const LANDING_CONTACT = {
  phoneDisplay: "157 0117 8441",
  phoneHref: "tel:15701178441",
  email: "15701178441@139.com",
  emailHref: "mailto:15701178441@139.com",
} as const;

function DesktopDownload({
  desktop,
  loading,
  className,
  children,
}: {
  desktop: Desktop;
  loading: boolean;
  className: string;
  children: ReactNode;
}) {
  const url =
    desktop?.url && /^(https?:\/\/|\/(?!\/))/.test(desktop.url)
      ? desktop.url
      : null;
  return url ? (
    <a className={className} href={url}>
      {children}
    </a>
  ) : (
    <button type="button" className={className} disabled>
      {loading ? "正在加载安装包…" : "暂未获取到安装包"}
    </button>
  );
}

function ReleaseList() {
  const [expanded, setExpanded] = useState(false);
  const visible = expanded ? landingUpdates.slice(0, 8) : landingUpdates.slice(0, 3);
  return (
    <>
      <div className="lp-release-list" data-reveal>
        {visible.map((item) => (
          <article className="lp-release-row" key={item.version}>
            <div>
              <div className="lp-release-ver">v{item.version}</div>
              <span className="lp-release-cat">{item.category}</span>
            </div>
            <div className="lp-release-body">
              <h3>{item.title}</h3>
              <p className="lp-release-desc">{item.description}</p>
              <ul className="lp-release-details">
                {item.details.slice(0, 3).map((detail) => (
                  <li key={detail}>{detail}</li>
                ))}
              </ul>
            </div>
          </article>
        ))}
      </div>
      {landingUpdates.length > 3 && (
        <div className="lp-release-more">
          <button
            type="button"
            className="lp-btn lp-btn-outline"
            aria-expanded={expanded}
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? "收起较早版本" : "查看近期更多版本"}
          </button>
        </div>
      )}
    </>
  );
}

function scrollToSection(id: string) {
  const target = document.getElementById(id);
  if (!target) return;
  const header = target.closest(".official-site")?.querySelector("header");
  const offset = (header?.getBoundingClientRect().height ?? 66) + 16;
  window.scrollTo({
    top: Math.max(0, window.scrollY + target.getBoundingClientRect().top - offset),
    behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
      ? "instant"
      : "smooth",
  });
}

function jump(event: MouseEvent<HTMLAnchorElement>, id: string) {
  event.preventDefault();
  scrollToSection(id);
}

const navItems = [
  { id: "xiaoman", label: "小满伙伴" },
  { id: "product-demo", label: "工作台体验" },
  { id: "flow", label: "业务链路" },
  { id: "modules", label: "核心能力" },
  { id: "download", label: "三端下载" },
  { id: "log", label: "版本更新" },
] as const;

export default function LandingPage() {
  const root = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const mobileMenuBtnRef = useRef<HTMLButtonElement>(null);
  const [activeXiaoman, setActiveXiaoman] = useState(0);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  useEffect(() => {
    if (!mobileNavOpen) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        setMobileNavOpen(false);
        mobileMenuBtnRef.current?.focus();
      }
    }
    function onPointerDown(event: globalThis.MouseEvent) {
      if (headerRef.current && !headerRef.current.contains(event.target as Node)) {
        setMobileNavOpen(false);
      }
    }
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [mobileNavOpen]);
  useEffect(() => {
    const previousTitle = document.title;
    document.title = "极序 Flow — 业务有序，经营有数";
    const stop = root.current ? installLandingMotion(root.current) : undefined;
    return () => {
      stop?.();
      document.title = previousTitle;
    };
  }, []);

  const [desktop, setDesktop] = useState<Desktop>(null);
  const [pdaVersion, setPdaVersion] = useState("");
  const [downloadsLoading, setDownloadsLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8000);
    async function load() {
      await Promise.allSettled([
        fetch("/latest.json", { cache: "no-store", signal: controller.signal })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (controller.signal.aborted) return;
            if (data && typeof data === "object") {
              setDesktop({
                version: typeof data.version === "string" ? data.version : undefined,
                url: typeof data.url === "string" ? data.url : undefined,
              });
            }
          }),
        fetch("/api/pda/version", { cache: "no-store", signal: controller.signal })
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (!controller.signal.aborted && typeof data?.data?.version === "string") {
              setPdaVersion(data.data.version);
            }
          }),
      ]);
      window.clearTimeout(timeout);
      setDownloadsLoading(false);
    }
    void load();
    return () => {
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  const latestUpdateVersion = landingUpdates[0]?.version || "";

  return (
    <div className="official-site" ref={root}>
      <a
        className="lp-skip-link"
        href="#top"
        onClick={(event) => jump(event, "top")}
      >
        跳到主要内容
      </a>
      <header className="lp-header" ref={headerRef}>
        <div className="lp-container lp-header-inner">
          <a
            className="lp-brand-link"
            href="#top"
            onClick={(event) => {
              setMobileNavOpen(false);
              jump(event, "top");
            }}
          >
            <SystemBrand
              variant="lockup"
              boxClassName="size-8 rounded-[8px]"
              wordmarkClassName="h-[19px] lp-brand-wordmark"
            />
            <span className="lp-brand-meta">ERP / WMS</span>
          </a>

          <nav className="lp-nav" aria-label="官网导航">
            {navItems.map((item) => (
              <a
                key={item.id}
                href={`#${item.id}`}
                onClick={(event) => jump(event, item.id)}
              >
                {item.label}
              </a>
            ))}
          </nav>

          <div className="lp-header-actions">
            <a className="lp-btn lp-btn-ghost-dark" href="#/login">
              进入系统
            </a>
            <a
              className="lp-btn lp-btn-light"
              href="#download"
              onClick={(event) => {
                setMobileNavOpen(false);
                jump(event, "download");
              }}
            >
              <span className="lp-header-dl-full">下载客户端</span>
              <span className="lp-header-dl-short">下载</span>
            </a>
            <button
              ref={mobileMenuBtnRef}
              type="button"
              className="lp-mobile-menu-btn"
              aria-expanded={mobileNavOpen}
              aria-controls="lp-mobile-nav"
              aria-label={mobileNavOpen ? "关闭导航菜单" : "打开导航菜单"}
              onClick={() => setMobileNavOpen((prev) => !prev)}
            >
              {mobileNavOpen ? (
                <X size={20} aria-hidden="true" />
              ) : (
                <Menu size={20} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

        {mobileNavOpen && (
          <nav
            id="lp-mobile-nav"
            className="lp-mobile-nav"
            aria-label="移动端官网导航"
          >
            <div className="lp-container lp-mobile-nav-list">
              {navItems.map((item) => (
                <a
                  key={item.id}
                  href={`#${item.id}`}
                  onClick={(event) => {
                    setMobileNavOpen(false);
                    jump(event, item.id);
                  }}
                >
                  {item.label}
                </a>
              ))}
            </div>
          </nav>
        )}
      </header>

      <main id="top">
        {/* ── 首屏深蓝品牌区 ── */}
        <section className="lp-hero-shell lp-hero">
          <div className="lp-container">
            <div className="lp-hero-grid">
              <div>
                <div className="lp-hero-kicker">
                  <span className="lp-hero-kicker-dot" aria-hidden="true" />
                  <span>
                    为有仓库的生意而做
                    {desktop?.version
                      ? ` · 当前版本 v${desktop.version}`
                      : latestUpdateVersion
                        ? ` · 最近更新说明 v${latestUpdateVersion}`
                        : ""}
                  </span>
                </div>
                <h1>
                  业务有序，
                  <br />
                  经营有数。
                </h1>
                <p className="lp-hero-sub">
                  自带业务伙伴「小满」的 ERP / WMS。登录即见小满，一句话查库存、起草单据、问商品知识库、做单自动提醒客户习惯与历史价，背后的订单、PDA 扫码仓储与往来账款实时对齐。
                </p>
                <div className="lp-hero-actions">
                  <a className="lp-btn lp-btn-lg lp-btn-light" href="#/login">
                    立即进入系统 <ArrowRight size={16} aria-hidden="true" />
                  </a>
                  <a
                    className="lp-btn lp-btn-lg lp-btn-ghost-dark"
                    href="#xiaoman"
                    onClick={(event) => jump(event, "xiaoman")}
                  >
                    体验小满六大场景
                  </a>
                  <a
                    className="lp-btn lp-btn-lg lp-btn-ghost-dark"
                    href="#download"
                    onClick={(event) => jump(event, "download")}
                  >
                    <Download size={16} aria-hidden="true" />
                    下载客户端
                  </a>
                </div>
              </div>

              <dl className="lp-hero-aside">
                <div className="lp-hero-fact">
                  <dt>小满常驻协同</dt>
                  <dd>覆盖开单占库、做单提醒、知识库速查、查账核销、卡点追单与经营导出。</dd>
                </div>
                <div className="lp-hero-fact">
                  <dt>一本真实账</dt>
                  <dd>每批货物绑定库存条码，入库、上架、拣货与出库全程有据可查。</dd>
                </div>
                <div className="lp-hero-fact">
                  <dt>三端同源同步</dt>
                  <dd>Windows 桌面端、Android 手持 PDA 与浏览器网页版共用同一份实时数据。</dd>
                </div>
              </dl>
            </div>
          </div>
        </section>

        {/* ── 首屏破界焦点：小满多场景旗舰展厅 ── */}
        <XiaomanShowcase
          activeIndex={activeXiaoman}
          onSelectIndex={setActiveXiaoman}
        />

        {/* ── 正式业务工作台实景舱 ── */}
        <section className="lp-band" id="product-demo" aria-labelledby="workbench-title">
          <div className="lp-container">
            <div className="lp-section-head">
              <h2 id="workbench-title">小满背后，是严谨的正式业务工作台。</h2>
              <p>
                小满不脱离业务单独运行，每一步查数与确认都直接衔接系统正式单据。切到下方五个真实场景，查看订单、仓库与账款如何严密配合。
              </p>
            </div>
            <ProductDemo />
          </div>
        </section>

        {/* ── 五步连贯链路 + 供货演进交互演示 ── */}
        <section className="lp-band lp-band-tint" id="flow" aria-labelledby="flow-title">
          <div className="lp-container">
            <div className="lp-section-head">
              <h2 id="flow-title">不多一步，不漏一单。</h2>
              <p>
                从接下客户订单到货款核销，五个环节首尾相接。仓内作业只按单据执行，账面与实物始终对齐。
              </p>
            </div>

            <ol className="lp-flow-list" data-reveal>
              {flowStages.map((stage) => (
                <li className="lp-flow-step" key={stage.step}>
                  <span className="lp-flow-num">{stage.step}</span>
                  <h3>{stage.title}</h3>
                  <p>{stage.summary}</p>
                </li>
              ))}
            </ol>

            <BusinessStory />
          </div>
        </section>

        {/* ── 前后对照与六大核心能力直达 ── */}
        <section className="lp-band" id="modules" aria-labelledby="modules-title">
          <div className="lp-container">
            <div className="lp-section-head">
              <h2 id="modules-title">老办法不是不行，是对不上。</h2>
              <p>
                表格、微信群和手工记账各记各的，生意一大就容易出错。把日常流转装进极序 Flow，每个人只做本岗的事，全局自然清楚。
              </p>
            </div>

            <div className="lp-compare-table" data-reveal>
              <div className="lp-compare-row lp-compare-head" aria-hidden="true">
                <span>日常事项</span>
                <span>以往做法</span>
                <span className="lp-compare-after">使用极序 Flow</span>
              </div>
              {compareRows.map((row) => (
                <div className="lp-compare-row" key={row.topic}>
                  <span className="lp-compare-topic">{row.topic}</span>
                  <span className="lp-compare-before">
                    <span className="lp-compare-label">以往做法</span>
                    {row.before}
                  </span>
                  <span className="lp-compare-after">
                    <span className="lp-compare-label">使用极序 Flow</span>
                    {row.after}
                  </span>
                </div>
              ))}
            </div>

            <div className="lp-cap-grid" data-reveal>
              {capabilityGroups.map((item) => (
                <article className="lp-cap-item" key={item.title}>
                  <div className="lp-cap-top">
                    <span className="lp-cap-tag">{item.tag}</span>
                    <a className="lp-cap-link" href={item.route}>
                      {item.link} <ArrowUpRight size={14} aria-hidden="true" />
                    </a>
                  </div>
                  <h3>{item.title}</h3>
                  <p>{item.description}</p>
                </article>
              ))}
            </div>
          </div>
        </section>

        {/* ── 三端协作与下载中心 ── */}
        <section className="lp-band lp-band-tint" id="download" aria-labelledby="download-title">
          <div className="lp-container">
            <div className="lp-section-head">
              <h2 id="download-title">办公室、仓库、路上，同一个系统。</h2>
              <p>
                按岗位选最顺手的端：坐班开单与打单用 Windows 桌面端，仓库扫码作业用 Android PDA，外出审批查数直接打开浏览器。
              </p>
            </div>

            <div className="lp-devices-visual" data-reveal aria-label="桌面端与手持 PDA 实时协同示意">
              <div className="lp-mock-desktop" aria-hidden="true">
                <div className="lp-mock-bar">
                  <span className="lp-mock-bar-left">
                    <SystemBrand boxClassName="size-5 rounded-[5px]" />
                    极序 Flow · 桌面端
                  </span>
                  <span>华东一仓 · 实时同步</span>
                </div>
                <div className="lp-mock-body">
                  <div className="lp-mock-nav">
                    <span>小满</span>
                    <span className="is-selected">销售订单</span>
                    <span>库存追溯</span>
                    <span>批次拣货</span>
                    <span>往来账款</span>
                  </div>
                  <div className="lp-mock-content">
                    <div className="lp-mock-content-head">
                      <b>待履约销售订单</b>
                      <span>办公室开单即派发</span>
                    </div>
                    <div className="lp-mock-row">
                      <b>缓冲铰链 · 全盖</b>
                      <span>80 件</span>
                      <span>待拣货</span>
                    </div>
                    <div className="lp-mock-row">
                      <b>隐藏式导轨 · 450mm</b>
                      <span>40 套</span>
                      <span>待复核</span>
                    </div>
                    <div className="lp-mock-row">
                      <b>上翻支撑 · 标准型</b>
                      <span>20 套</span>
                      <span>待出库</span>
                    </div>
                    <p className="lp-mock-sync">办公室确认占库后，仓库 PDA 即刻收到对应拣货与复核任务。</p>
                  </div>
                </div>
              </div>

              <div className="lp-mock-pda" aria-hidden="true">
                <div className="lp-pda-notch" />
                <div className="lp-pda-screen">
                  <div className="lp-pda-top">
                    <span>仓库 · PDA</span>
                    <strong>扫码复核</strong>
                  </div>
                  <div className="lp-pda-barcode" />
                  <div className="lp-pda-sku">缓冲铰链 · 全盖</div>
                  <p className="lp-pda-qty">
                    任务数量 <b>80 件</b> · 货位 A-03
                  </p>
                  <div className="lp-pda-btn">扫码核验并出库</div>
                </div>
              </div>
            </div>

            <div className="lp-download-grid" data-reveal>
              <article className="lp-download-card is-featured">
                <div className="lp-download-head">
                  <h3>Windows 桌面端</h3>
                  {desktop?.version && <span className="lp-ver-tag">v{desktop.version}</span>}
                </div>
                <p>
                  适合办公室日常开单、查报表与连接热敏条码打印机，支持新版本自动检测与一键升级。
                </p>
                <span className="lp-download-meta">
                  <Monitor size={13} className="lp-download-meta-icon" aria-hidden="true" />
                  Windows 10 及以上 · 64 位安装包
                </span>
                <DesktopDownload
                  desktop={desktop}
                  loading={downloadsLoading}
                  className="lp-btn lp-btn-primary"
                >
                  <Download size={15} aria-hidden="true" />
                  下载 Windows 安装包
                </DesktopDownload>
              </article>

              <article className="lp-download-card">
                <div className="lp-download-head">
                  <h3>Android PDA 手持端</h3>
                  {pdaVersion && <span className="lp-ver-tag">v{pdaVersion}</span>}
                </div>
                <p>
                  专为仓库扫码终端打造。收货、上架、拣货、分拣复核、调拨与盘点全程扫码完成。
                </p>
                <span className="lp-download-meta">
                  <Smartphone size={13} className="lp-download-meta-icon" aria-hidden="true" />
                  适用于 Android 扫码手持设备 · 作业前绑定仓库
                </span>
                <a className="lp-btn lp-btn-outline" href="/api/pda/download">
                  <Download size={15} aria-hidden="true" />
                  下载 PDA 安装包
                </a>
              </article>

              <article className="lp-download-card">
                <div className="lp-download-head">
                  <h3>浏览器网页版</h3>
                  <span className="lp-ver-tag">免安装</span>
                </div>
                <p>
                  打开主流浏览器即可使用，与桌面端功能一致。管理者外出也能随时看库存、批单据、问小满。
                </p>
                <span className="lp-download-meta">
                  <Globe size={13} className="lp-download-meta-icon" aria-hidden="true" />
                  使用已有企业账号直接登录
                </span>
                <a className="lp-btn lp-btn-outline" href="#/login">
                  打开网页版 <ArrowUpRight size={15} aria-hidden="true" />
                </a>
              </article>
            </div>
          </div>
        </section>

        {/* ── 版本更新 ── */}
        <section className="lp-band" id="log" aria-labelledby="log-title">
          <div className="lp-container">
            <div className="lp-section-head">
              <h2 id="log-title">持续演进，一直在变好。</h2>
              <p>每个版本均经三端完整回归与安装包校验后发布，更新内容清晰可查。</p>
            </div>
            <ReleaseList />
          </div>
        </section>

        {/* ── 常见问题 ── */}
        <section className="lp-band lp-band-tint" id="faq" aria-labelledby="faq-title">
          <div className="lp-container">
            <div className="lp-section-head">
              <h2 id="faq-title">先问清楚，再开始。</h2>
            </div>
            <div className="lp-faq-list" data-reveal>
              {faqItems.map((item) => (
                <details className="lp-faq-item" key={item.question}>
                  <summary>
                    <span>{item.question}</span>
                    <span className="lp-faq-plus" aria-hidden="true">
                      +
                    </span>
                  </summary>
                  <p>{item.answer}</p>
                </details>
              ))}
            </div>
          </div>
        </section>

        {/* ── 底部深蓝行动区 ── */}
        <section className="lp-closing" aria-label="开始使用极序 Flow">
          <div className="lp-container lp-closing-inner">
            <div>
              <h2>业务有序，经营有数。</h2>
              <p>装好桌面端或直接登录网页版，今天就能理顺订单、仓库与账款。</p>
            </div>
            <div className="lp-closing-actions">
              <DesktopDownload
                desktop={desktop}
                loading={downloadsLoading}
                className="lp-btn lp-btn-lg lp-btn-light"
              >
                <Download size={16} aria-hidden="true" />
                下载 Windows 版
              </DesktopDownload>
              <a className="lp-btn lp-btn-lg lp-btn-ghost-dark" href={LANDING_CONTACT.phoneHref}>
                <Phone size={15} aria-hidden="true" />
                电话聊聊 · {LANDING_CONTACT.phoneDisplay}
              </a>
            </div>
          </div>
        </section>
      </main>

      <footer className="lp-footer">
        <div className="lp-container">
          <div className="lp-footer-grid">
            <div>
              <SystemBrand
                variant="lockup"
                boxClassName="size-8 rounded-[8px]"
                wordmarkClassName="h-[19px] lp-brand-wordmark"
              />
              <p className="lp-footer-desc">
                为有仓库的生意，理顺每一天。集订单、仓储、往来账款与小满协同于一体的企业管理系统。
              </p>
            </div>

            <div>
              <h3>产品与下载</h3>
              <div className="lp-footer-links">
                <a href="#download" onClick={(event) => jump(event, "download")}>
                  Windows 桌面端
                </a>
                <a href="#download" onClick={(event) => jump(event, "download")}>
                  Android PDA 手持端
                </a>
                <a href="#/login">浏览器网页版</a>
                <a href="#log" onClick={(event) => jump(event, "log")}>
                  版本更新日志
                </a>
                <a href="#faq" onClick={(event) => jump(event, "faq")}>
                  常见问题
                </a>
              </div>
            </div>

            <div>
              <h3>核心业务</h3>
              <div className="lp-footer-links">
                <a href="#xiaoman" onClick={(event) => jump(event, "xiaoman")}>
                  小满与知识库
                </a>
                <a href="#modules" onClick={(event) => jump(event, "modules")}>
                  采购与补货
                </a>
                <a href="#modules" onClick={(event) => jump(event, "modules")}>
                  销售与授信
                </a>
                <a href="#modules" onClick={(event) => jump(event, "modules")}>
                  仓储与条码追溯
                </a>
                <a href="#modules" onClick={(event) => jump(event, "modules")}>
                  往来账款与财务
                </a>
              </div>
            </div>

            <div>
              <h3>聊聊您的业务</h3>
              <a className="lp-footer-tel" href={LANDING_CONTACT.phoneHref}>
                {LANDING_CONTACT.phoneDisplay}
              </a>
              <p className="lp-footer-mail">
                邮箱 ·{" "}
                <a className="lp-footer-mail-link" href={LANDING_CONTACT.emailHref}>
                  {LANDING_CONTACT.email}
                </a>
              </p>
            </div>
          </div>

          <div className="lp-footer-legal">
            <span>© 2026 极序 Flow</span>
            <span>ERP / WMS 企业管理系统</span>
            <span className="lp-num">
              {desktop?.version
                ? `当前桌面版本 v${desktop.version}`
                : latestUpdateVersion
                  ? `最近更新说明 v${latestUpdateVersion}`
                  : "版本信息以发布清单为准"}
            </span>
          </div>
        </div>
      </footer>

      <LandingXiaomanPet
        activeScene={activeXiaoman}
        onPickScene={(index) => {
          setActiveXiaoman(index);
          scrollToSection("xiaoman");
        }}
        onGoDownload={() => scrollToSection("download")}
      />
    </div>
  );
}
