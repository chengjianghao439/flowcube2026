import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { postSupplierRefundApi, ownSupplierRefundApi } from '@/api/supplier-refunds';
import type { RefundAck, RefundSpec } from '@/types/supplier-refund';
import { captureRefundOwner, refundOwnerCurrent, refundConfig, refundEpoch, refundActivityEpoch, refundRevision, subscribeRefund, canonicalRefund, ownRefundRecords, readRefundRecords, saveRefundRecord, confirmRefundRecord, removeRefundRecords, refundRecordIdentity, refundRecordImmutableIdentity, refundAckMatches, type RefundRecord } from '@/lib/supplierRefundRecovery';
const running = new Set<string>();
export function useOwnRefundRecords() { useSyncExternalStore(subscribeRefund, refundRevision); return ownRefundRecords(); }
/** Complete immutable POST snapshot; only an explicit own-result GET resolves uncertainty. */
export function useSupplierRefundOperation(draftIdentity: string, active: boolean, mayWrite: () => boolean) {
    useSyncExternalStore(subscribeRefund, refundRevision);
    const [owner] = useState(captureRefundOwner), qc = useQueryClient(), mounted = useRef(true);
    const latest = useRef({ draftIdentity, active, generation: 0, mayWrite });
    if (latest.current.draftIdentity !== draftIdentity || latest.current.active !== active)
        latest.current.generation++;
    Object.assign(latest.current, { draftIdentity, active, mayWrite });
    const generation = latest.current.generation, activity = refundActivityEpoch();
    useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
    const [busy, setBusy] = useState(false), [feedback, setFeedback] = useState<{
        text: string;
        epoch: number;
    } | null>(null), [, draw] = useState(0);
    const answer = useRef<{
        ack: RefundAck;
        epoch: number;
    } | null>(null), completed = useRef(false);
    const current = (o = captureRefundOwner()) => mounted.current && latest.current.active && latest.current.draftIdentity === draftIdentity && latest.current.generation === generation && refundActivityEpoch() === activity && refundOwnerCurrent(o);
    const writeCurrent = () => current(owner) && latest.current.mayWrite();
    const originals = (o = captureRefundOwner()) => readRefundRecords().filter(r => r.draftIdentity === draftIdentity && r.userId === o.userId && r.baseURL === o.baseURL);
    const state = ownRefundRecords(), runKey = canonicalRefund([owner.userId, owner.baseURL, draftIdentity]);
    const error = (o: ReturnType<typeof captureRefundOwner>, text: string) => { if (current(o))
        setFeedback({ text, epoch: o.epoch }); };
    async function finish(record: RefundRecord, ack: RefundAck, o: ReturnType<typeof captureRefundOwner>) {
        const frozen: RefundRecord[] = JSON.parse(canonicalRefund([{ ...record, phase: 'confirmed', result: ack }]));
        const cash = frozen[0], cashAck = cash.result as RefundAck;
        try {
            if (!current(o)) return null;
            if (!refundAckMatches(record, cashAck) || record.phase === 'confirmed' && canonicalRefund(record.result) !== canonicalRefund(cashAck))
                throw Error('原确认结果已变化，请人工核对');
            if (record.phase !== 'confirmed') confirmRefundRecord(record, cashAck);
            if (!current(o)) return null;
            function checkedOriginalGroup() {
                const all = originals(o);
                if (all.length !== frozen.length) throw Error('原确认请求组已变化，完整请求保留');
                return frozen.map(expected => {
                    const saved = all.find(r => refundRecordIdentity(r) === refundRecordIdentity(expected));
                    if (!saved || saved.phase !== 'confirmed' || refundRecordImmutableIdentity(saved) !== refundRecordImmutableIdentity(expected)
                        || canonicalRefund(saved.result) !== canonicalRefund(expected.result)
                        || !refundAckMatches(expected, saved.result))
                        throw Error('原确认完整身份或结果已变化，请人工核对');
                    return saved;
                });
            }
            checkedOriginalGroup();
            let refreshFailed = false;
            for (const queryKey of [['supplier-refunds'], ['supplier-refund-detail'], ['returns'], ['payments'], ['approval-pending'], ['dash-pending-approvals']]) {
                if (!current(o)) return null;
                try { await qc.invalidateQueries({ queryKey }); } catch { refreshFailed = true; }
                if (!current(o)) return null;
            }
            if (refreshFailed) throw Error('原动作已成功，列表刷新失败；完整记录已保留，请主动核对原结果');
            if (!current(o)) return null;
            removeRefundRecords(checkedOriginalGroup(), () => current(o));
            if (!current(o)) return null;
            completed.current = true;
            answer.current = { ack: cashAck, epoch: o.epoch };
            error(o, '原结果已确认，禁止重复提交');
            return cashAck;
        } catch (e) {
            if (current(o)) { answer.current = null; }
            throw e;
        }
    }
    async function guarded(o: ReturnType<typeof captureRefundOwner>, run: () => Promise<RefundAck | null>) { if (running.has(runKey))
        return null; running.add(runKey); if (current(o))
        setBusy(true); try {
        return await run();
    }
    catch (e) {
        if (current(o)) { answer.current = null; }
        error(o, e instanceof Error ? e.message : '原退款结果待核对');
        return null;
    }
    finally {
        running.delete(runKey);
        if (mounted.current) {
            setBusy(false);
            draw(n => n + 1);
        }
    } }
    const makeRecord = (spec: RefundSpec, o: ReturnType<typeof captureRefundOwner>): RefundRecord => JSON.parse(canonicalRefund({ ...spec, version: 1, userId: o.userId, baseURL: o.baseURL, sessionGeneration: o.sessionGeneration, epoch: o.epoch, activeGeneration: generation, method: 'post', createdAt: Date.now(), phase: 'pending' }));
    async function send(record: RefundRecord, o: ReturnType<typeof captureRefundOwner>) {
        const ack = await postSupplierRefundApi(record.path, record.body, record.requestKey, refundConfig(o));
        if (!current(o))
            return null;
        if (!refundAckMatches(record, ack))
            throw Error('成功结果身份不一致，原请求已保留');
        return finish(record, ack, o);
    }
    async function submit(spec: RefundSpec) { return guarded(owner, async () => { if (!writeCurrent() || spec.draftIdentity !== draftIdentity || originals(owner).length || completed.current)
        return null; const record = makeRecord(spec, owner); saveRefundRecord(record); if (!writeCurrent())
        return null; return send(record, owner); }); }
    async function queryOriginal() {
        const o = captureRefundOwner();
        return guarded(o, async () => {
            if (!current(o))
                return null;
            const records = originals(o), original = records.find(r => r.kind !== 'backfill');
            if (!original)
                return null;
            if (original.phase === 'confirmed')
                return finish(original, original.result as RefundAck, o);
            const receipt = await ownSupplierRefundApi(original.operationUuid, { action: original.action, requestKey: original.requestKey }, refundConfig(o));
            if (!current(o))
                return null;
            if (receipt.status !== 'success') {
                if (!['pending', 'not_found'].includes(receipt.status))
                    throw Error('原结果状态不明确');
                error(o, receipt.status === 'pending' ? '原请求仍在处理，请稍后主动查询' : '暂未找到原结果；完整请求已保留，请人工核对，不会自动重发');
                return null;
            }
            if (receipt.resourceType !== 'supplier_refund_order' || receipt.resourceId !== receipt.data?.id || !refundAckMatches(original, receipt.data))
                throw Error('原结果资源或身份不一致，请人工核对');
            return finish(original, receipt.data, o);
        });
    }
    return { submit, queryOriginal, busy,
        result: current() && answer.current?.epoch === refundEpoch() ? answer.current.ack : null,
        error: state.error || (current() && feedback?.epoch === refundEpoch() ? feedback.text : ''),
        pending: state.records.some(r => r.draftIdentity === draftIdentity),
        get blocked() { try {
            return !!state.error || completed.current || running.has(runKey) || originals(owner).length > 0 || !refundOwnerCurrent(owner);
        }
        catch {
            return true;
        } },
        canApply: (ack: RefundAck) => current() && answer.current?.ack === ack && answer.current.epoch === refundEpoch(),
    };
}
