/** 续页保留归属和页码。仅使用可安全嵌入 CSS 的系统单号，首张已有完整抬头。 */
export function continuationCss(documentNo?: string, rightInsetMm = 0) {
  if (typeof window === 'undefined' || !('CSSMarginRule' in window)) return ''
  if (!documentNo || !/^[A-Za-z0-9._/-]{1,48}$/.test(documentNo)) return ''
  return `
    @page {
      @bottom-right {
        content: "${documentNo}    ·    " counter(page) " / " counter(pages);
        padding-right: ${rightInsetMm}mm;
        vertical-align: middle;
        font: 8pt Arial, sans-serif;
        color: #505050;
      }
    }
    @page :first { @bottom-right { content: none; } }
  `
}
