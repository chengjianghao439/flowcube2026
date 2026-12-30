import { FormField } from '@/components/shared/FormField'
import { WarehouseSelect } from '@/components/shared/WarehouseSelect'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LOCATION_STATUS_OPTIONS } from '@/types/locations'
import { inspectLocation, segments, type LocationDraft } from './locationFields'

export function LocationForm({ form, locked, conflict, change }: {
  form: LocationDraft
  locked: boolean
  conflict: boolean
  change: (patch: Partial<LocationDraft>) => void
}) {
  const { code, legacy, missing, addressError, capacityError, formError } = inspectLocation(form)
  const notice = conflict ? '资料已被其他人修改。本次输入已保留，请记录修改内容，关闭后重新打开库位核对。' : formError
  return (
    <div className="space-y-3">
      {notice && <p role="alert" className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink">{notice}</p>}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <FormField id="location-warehouse" label="仓库" required={!form.original}>
          {field => <WarehouseSelect {...field} disabled={locked || !!form.original}
            value={form.warehouseId || null} onChange={id => !locked && change({ warehouseId: id ?? 0 })}
            placeholder="选择仓库" />}
        </FormField>
        <FormField id="location-name" label="库位名称">
          {field => <Input {...field} maxLength={100} value={form.name} onChange={e => change({ name: e.target.value })} placeholder="可选" />}
        </FormField>
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {segments.map(([key, label]) => (
          <FormField key={key} id={'location-' + key} label={label} required={!legacy}>
            {field => <Input {...field} placeholder={key === 'zone' ? '如 A' : '如 01'}
              value={form[key]} onChange={e => change({ [key]: e.target.value })} />}
          </FormField>
        ))}
        <FormField id="location-code" label="库位编码">
          {field => <Input {...field} className="bg-muted/50 font-mono" placeholder="自动生成" value={code}
            title={code} readOnly aria-invalid={!!addressError} aria-describedby={addressError ? 'location-address-error' : undefined} />}
        </FormField>
      </div>
      {addressError && <p id="location-address-error" role="alert" className="text-sm text-destructive">{addressError}</p>}
      {missing && !locked && <p role="status" className="text-helper">还需{missing}{!code && '，填齐后自动生成库位编码'}。</p>}
      <div className="grid grid-cols-2 gap-3">
        <FormField id="location-capacity" label={<>容量 <span className="text-xs font-normal text-muted-foreground">（0 表示不限）</span></>}
          description={capacityError ? <span role="alert" className="text-destructive">{capacityError}</span>
            : form.capacity === null ? '未读取到容量，保存时保持原值。' : undefined}>
          {field => <Input {...field} inputMode="numeric" autoComplete="off" aria-invalid={!!capacityError}
            value={form.capacity ?? ''} disabled={locked || form.capacity === null} placeholder={form.capacity === null ? '未返回' : '请输入整数'}
            onChange={e => change({ capacity: e.target.value })} />}
        </FormField>
        <FormField id="location-status" label="状态">
          {field => <Select disabled={locked} value={String(form.status)} onValueChange={v => !locked && change({ status: Number(v) })}>
            <SelectTrigger {...field}><SelectValue placeholder="选择状态" /></SelectTrigger>
            <SelectContent>
              {LOCATION_STATUS_OPTIONS.map(option => (
                <SelectItem key={option.value} value={String(option.value)}>{option.label}</SelectItem>
              ))}
            </SelectContent>
          </Select>}
        </FormField>
      </div>
      <FormField id="location-remark" label="备注">
        {field => <Input {...field} maxLength={200} placeholder="可选" value={form.remark} onChange={e => change({ remark: e.target.value })} />}
      </FormField>
    </div>
  )
}
