import type { ReactNode } from 'react'

export interface ProductIdentitySummaryValue {
  productCode?: string | null; code?: string | null
  productName?: string | null; name?: string | null
  articleNumber?: string | null; spec?: string | null; color?: string | null
}

/** 单据商品列集中展示原行身份字段，不补查主数据或改写提交内容。 */
export function ProductIdentitySummary({ product, name, details }: { product: ProductIdentitySummaryValue; name?: ReactNode; details?: ReactNode }) {
  const code = product.productCode ?? product.code
  const metadata = [product.spec && `型号 ${product.spec}`, product.color && `颜色 ${product.color}`].filter(Boolean).join(' · ')
  return <div className="min-w-0 space-y-0.5 whitespace-normal [overflow-wrap:anywhere]">
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 font-medium leading-5">
      {code && <span className="shrink-0 font-mono text-xs text-muted-foreground">{code}</span>}
      <div className="min-w-0 flex-1">{name ?? product.productName ?? product.name ?? '—'}</div>
    </div>
    {(metadata || product.articleNumber) && (
      <div className="text-xs leading-4 text-muted-foreground/85">
        {details ?? <>
          {metadata}
          {metadata && product.articleNumber && ' · '}
          {product.articleNumber && <span className="inline-block max-w-full align-top">供应商型号 {product.articleNumber}</span>}
        </>}
      </div>
    )}
  </div>
}
