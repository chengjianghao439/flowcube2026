import { TableTextPreview } from './TableTextPreview'
import type { ReactNode } from 'react'

export interface ProductIdentitySummaryValue {
  productCode?: string | null; code?: string | null
  productName?: string | null; name?: string | null
  articleNumber?: string | null; spec?: string | null; color?: string | null
}

/** 单据商品列集中展示原行身份字段，不补查主数据或改写提交内容。 */
export function ProductIdentitySummary({ product, name, details, previewDetails }: { previewDetails?: boolean; product: ProductIdentitySummaryValue; name?: ReactNode; details?: ReactNode }) {
  const code = product.productCode ?? product.code
  const metadata = [product.spec && `型号 ${product.spec}`, product.color && `颜色 ${product.color}`].filter(Boolean).join(' · ')
  const article = product.articleNumber ? `供应商型号 ${product.articleNumber}` : ''
  const fullText = [metadata, article].filter(Boolean).join(' · ')
  return <div className="min-w-0 space-y-0.5 whitespace-normal [overflow-wrap:anywhere]">
    <div className="font-medium leading-5">
      {code && <span className="mr-2 inline-block max-w-full font-mono text-xs text-muted-foreground">{code}</span>}
      {name ?? product.productName ?? product.name ?? '—'}
    </div>
    {(metadata || product.articleNumber) && (
      <div className="text-xs leading-4 text-foreground/75">
        {details ?? (previewDetails ? <TableTextPreview title="商品规格" value={fullText}>{fullText}</TableTextPreview> : <>
          {metadata}
          {metadata && product.articleNumber && ' · '}
          {product.articleNumber && <span className="inline-block max-w-full align-top">供应商型号 {product.articleNumber}</span>}
        </>)}
      </div>
    )}
  </div>
}
