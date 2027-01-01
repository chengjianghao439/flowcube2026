import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { getCycleRulesApi, saveCycleRulesApi } from '@/api/stockcheck'
import { useGlobalPolicyWriteCapability } from '@/hooks/useGlobalPolicyWriteCapability'
import { useVisibleQuery } from '@/hooks/useVisibleQuery'
import { toast } from '@/lib/toast'
import { validPositiveInt } from './abc.model'
import type { CycleRule, CycleRulesResult } from '@/types/stockcheck'

export interface RuleInput extends Pick<CycleRule, 'abcClass' | 'enabled' | 'isOverride'> {
  intervalDays: string
  batchLimit: string
}

interface RuleDraft {
  base: CycleRulesResult
  rows: RuleInput[]
}

function completeVersion(data: CycleRulesResult, target: number) {
  return data.warehouseId === target && typeof data.version === 'string' && data.version.length > 0 &&
    Array.isArray(data.rules) && data.rules.length === 3 && ['A', 'B', 'C'].every(cls => {
      const row = data.rules.find(r => r.abcClass === cls)
      return !!row && typeof row.enabled === 'boolean' && typeof row.isOverride === 'boolean' &&
        Number.isInteger(row.intervalDays) && validPositiveInt(String(row.intervalDays)) &&
        Number.isInteger(row.batchLimit) && validPositiveInt(String(row.batchLimit))
    })
}

function inputs({ rules }: CycleRulesResult): RuleInput[] {
  return rules.map(r => ({ ...r, intervalDays: String(r.intervalDays), batchLimit: String(r.batchLimit) }))
}

export function changed(a: RuleInput, b: RuleInput) {
  return a.enabled !== b.enabled || a.intervalDays !== b.intervalDays || a.batchLimit !== b.batchLimit
}

// 合并来源可以是编辑起点，也可以是上一次点击保存的内容。两种情况都只把之后改动过的字段带到新基线。
function mergeEdits(from: RuleInput[], local: RuleInput[], base: CycleRulesResult): RuleDraft {
  const rows = inputs(base).map(fresh => {
    const prior = from.find(r => r.abcClass === fresh.abcClass)
    const current = local.find(r => r.abcClass === fresh.abcClass)
    if (!prior || !current) return fresh
    return {
      ...fresh,
      intervalDays: current.intervalDays !== prior.intervalDays ? current.intervalDays : fresh.intervalDays,
      batchLimit: current.batchLimit !== prior.batchLimit ? current.batchLimit : fresh.batchLimit,
      enabled: current.enabled !== prior.enabled ? current.enabled : fresh.enabled,
    }
  })
  return { base, rows }
}

function changedRows({ base, rows }: RuleDraft) {
  const original = inputs(base)
  return rows.filter((row, i) => changed(row, original[i]))
}

function saveBody(draft: RuleDraft) {
  const { warehouseId, version } = draft.base
  const changes = changedRows(draft)
  // 旧版服务允许显式保存全局默认。仓库从不把未改动的继承项写成本仓覆盖。
  const rows = !version && !warehouseId && !changes.length ? draft.rows : changes
  return {
    warehouseId, ...(version && { expectedVersion: version }),
    rules: rows.map(row => ({
      abcClass: row.abcClass, intervalDays: Number(row.intervalDays), batchLimit: Number(row.batchLimit), enabled: row.enabled,
    })),
  }
}

export function useCycleRules(warehouseId: number, canManage: boolean, active: boolean) {
  const qc = useQueryClient()
  const globalPolicy = useGlobalPolicyWriteCapability(active && canManage && warehouseId === 0)
  const canEdit = active && canManage && (warehouseId > 0 || globalPolicy.allowed)
  const [editing, setEditing] = useState<RuleDraft | null>(null)
  const draft = editing?.base.warehouseId === warehouseId ? editing : null
  const query = useVisibleQuery({
    queryKey: ['cycle-rules', warehouseId],
    enabled: active,
    queryFn: async () => {
      const data = await getCycleRulesApi(warehouseId || undefined)
      if (data.warehouseId != null && data.warehouseId !== warehouseId) throw new Error('盘点规则与当前仓库不符，请重新读取')
      if (data.version !== undefined && !completeVersion(data, warehouseId)) throw new Error('盘点规则不完整，请重新读取')
      return { ...data, warehouseId }
    },
  })
  const latest = query.data
  const saved = latest ? inputs(latest) : []
  const original = draft ? inputs(draft.base) : []
  const dirty = !!draft && changedRows(draft).length > 0
  const editingNow = !!draft && canEdit
  const rows = editingNow ? draft.rows : saved
  const differences = saved.filter(row => {
    const old = original.find(r => r.abcClass === row.abcClass)
    return !old || changed(row, old) || row.isOverride !== old.isOverride
  })
  const conflict = !!draft && !!latest && (draft.base.version !== latest.version ||
    differences.length > 0 || saved.length !== original.length)

  const save = useMutation({
    mutationFn: async (submitted: RuleDraft) => {
      const target = submitted.base.warehouseId
      if (!canEdit || target !== warehouseId || (!target && !globalPolicy.isAllowed())) throw Error('当前无权修改该范围的规则')
      const body = saveBody(submitted)
      const response = await saveCycleRulesApi(body, { skipGlobalError: true, automaticReplay: false })
      const applied = !submitted.base.version || (response && completeVersion(response, target)
        && response.version !== submitted.base.version && body.rules.every(change => {
          const saved = response.rules.find(r => r.abcClass === change.abcClass)
          return saved && saved.intervalDays === change.intervalDays && saved.batchLimit === change.batchLimit
            && saved.enabled === change.enabled && saved.isOverride === (target > 0)
        }))
      if ((response?.warehouseId != null && response.warehouseId !== target) || !applied) {
        throw Object.assign(new Error('保存结果不完整，请核对最新规则'), { code: 'CYCLE_RULES_CHANGED' })
      }
      if (response?.rules) return { ...response, warehouseId: target }
      // 兼容无版本、只确认成功的旧接口，随后重新读取服务器结果。
      return { warehouseId: target, rules: submitted.rows.map(row => ({
        ...row, intervalDays: Number(row.intervalDays), batchLimit: Number(row.batchLimit),
      })) } as CycleRulesResult
    },
    onSuccess: (result, submitted) => {
      const target = submitted.base.warehouseId
      qc.setQueryData(['cycle-rules', target], result)
      setEditing(current => {
        if (current?.base !== submitted.base) return current
        const next = mergeEdits(submitted.rows, current.rows, result)
        return changedRows(next).length ? next : null
      })
      toast.success('分批盘点规则已保存')
      void qc.invalidateQueries({ queryKey: target ? ['cycle-rules', target] : ['cycle-rules'] })
      void qc.invalidateQueries({ queryKey: ['cycle-coverage'] })
    },
    onError: async (error, submitted) => {
      toast.error(error.message || '保存失败')
      if ((error as { code?: string }).code === 'CYCLE_RULES_CHANGED') {
        await qc.invalidateQueries({ queryKey: ['cycle-rules', submitted.base.warehouseId] })
      }
    },
  })

  const reading = query.isFetching || !query.isSuccess
  const invalid = rows.some(row => !validPositiveInt(row.intervalDays) || !validPositiveInt(row.batchLimit))
  const canSave = editingNow && !conflict && !reading && !save.isPending && !invalid && rows.length > 0
    && (dirty || (warehouseId === 0 && !draft.base.version))
  function patch(abcClass: string, change: Partial<RuleInput>) {
    if (!editingNow) return
    setEditing(current => !current ? null : {
      ...current, rows: current.rows.map(r => r.abcClass === abcClass ? { ...r, ...change } : r),
    })
  }
  return {
    query, globalPolicy, canEdit, editingNow, dirty, conflict, rows, saved, original, differences,
    saving: save.isPending, canSave, reading, invalid, patch,
    start: () => { if (canEdit && !reading && latest) setEditing({ base: latest, rows: saved }) },
    cancel: () => setEditing(null),
    submit: () => { if (canSave && draft) save.mutate(draft) },
    rebase: () => {
      if (latest && draft && editingNow && !reading && !save.isPending) setEditing(mergeEdits(original, draft.rows, latest))
    },
  }
}
