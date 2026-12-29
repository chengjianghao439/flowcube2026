import { InlineHelp } from '@/components/shared/CompactDisclosure'
import { RecoveryListButton } from '@/components/shared/RecoveryListButton'
import PageHeader from '@/components/shared/PageHeader'
import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { useOwnRefundRecords, useSupplierRefundOperation } from '@/hooks/useSupplierRefundOperation';
import { useActiveWorkspaceTab } from '@/hooks/useActiveWorkspaceTab';
import { ownRefundRecords, refundEpoch, type RefundRecord } from '@/lib/supplierRefundRecovery';
import { MAX_WORKSPACE_TABS, useWorkspaceStore } from '@/store/workspaceStore';
import { RefundRecoveryPanel } from './RecoveryPanel';
const path = '/supplier-refunds/recovery';
export function RefundRecoveryEntry() { const state = useOwnRefundRecords(), navigate = useNavigate(); if (!state.records.length && !state.error)
    return null; function open() { const own = ownRefundRecords(); if (!own.records.length && !own.error)
    return; const store = useWorkspaceStore.getState(); if (!store.tabs.some(t => t.key === path) && store.tabs.length >= MAX_WORKSPACE_TABS)
    return; if (store.addTab({ key: path, path, title: '退款结果核对' }))
    navigate(path); } return <Button type="button" variant="outline" onClick={open}>退款结果核对</Button>; }
function Item({ record }: {
    record: RefundRecord;
}) { const active = useActiveWorkspaceTab(), write = useSupplierRefundOperation(record.draftIdentity, active, () => false); return <section className="space-y-2"><h2 className="mb-3 text-section-title">{record.kind === 'create' ? '退款草稿' : `退款单 ${record.refundId}`}原请求</h2><RefundRecoveryPanel write={write}/>{write.result && <p role="status" className="rounded-md border border-success/30 bg-success/5 px-3 py-2 text-sm text-success-ink">已核对本人原结果 <span className="font-mono">{write.result.refundNo}</span>，请按当前查看权限在业务列表核对详情。</p>}</section>; }
function Records() { const own = useOwnRefundRecords(), [known, setKnown] = useState(own.records.filter(r => r.kind !== 'backfill')); useEffect(() => setKnown(old => { const added = own.records.filter(r => r.kind !== 'backfill' && !old.some(x => x.draftIdentity === r.draftIdentity)); return added.length ? [...old, ...added] : old; }), [own.records]); return <>{own.error ? <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm text-destructive-ink">{own.error}</p> : known.length ? known.map(r => <Item key={r.draftIdentity} record={r}/>) : <p className="rounded-md border border-border bg-muted/20 px-4 py-6 text-center text-sm text-muted-foreground">当前账号与服务器没有待核对退款请求。</p>}</>; }
/** Auth-only own receipt recovery: no source, details, accounts, price or writing form. */
export default function RefundRecoveryPage() { useOwnRefundRecords(); return <div className="space-y-4"><PageHeader title="退款结果核对" actions={<RecoveryListButton path="/supplier-refunds" />}
        description={<>查询原退款与补录结果，不自动重发。<InlineHelp label="核对规则">保留原请求、金额与真实日期，主动查询本人在原服务器发出的退款或补录结果。查看与写入权限撤回后仍可核原结果，不自动重发。</InlineHelp></>}  />

      <Records key={refundEpoch()}/></div>; }
