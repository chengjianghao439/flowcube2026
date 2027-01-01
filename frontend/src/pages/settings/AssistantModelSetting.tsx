import { useEffect, useState, useSyncExternalStore } from 'react'
import { RefreshCw } from 'lucide-react'
import { assistantModelKey, listAssistantModelsApi, readAssistantModel, type AssistantModels } from '@/api/assistant'
import { getApiClientBaseURL, subscribeApiClientBaseURL } from '@/api/clientBase'
import { useSectionActive } from '@/components/layout/SectionVisibilityContext'
import { Button } from '@/components/ui/button'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { toast } from '@/lib/toast'
import { useAuthStore } from '@/store/authStore'
import { useCompanyStore } from '@/store/companyStore'

function ModelPicker({ storageKey }: { storageKey: string }) {
  const active = useSectionActive()
  const [catalog, setCatalog] = useState<AssistantModels>()
  const [preferred, setPreferred] = useState(() => readAssistantModel(storageKey))
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (!active) return
    const ctrl = new AbortController()
    setLoading(true)
    setFailed(false)
    setPreferred(readAssistantModel(storageKey))
    void listAssistantModelsApi(ctrl.signal).then(result => {
      if (ctrl.signal.aborted) return
      if (!result?.items?.length) throw new Error()
      setCatalog(result)
    }).catch(() => {
      if (!ctrl.signal.aborted) setFailed(true)
    }).finally(() => {
      if (!ctrl.signal.aborted) setLoading(false)
    })
    return () => ctrl.abort()
  }, [active, storageKey, refresh])

  const selected = preferred || catalog?.defaultId || ''
  const current = catalog?.items.find(m => m.id === selected)
  const save = (id: string) => {
    if (!active || failed || loading || storageKey !== assistantModelKey() || !catalog?.items.some(m => m.id === id)) return
    try {
      localStorage.setItem(storageKey, id)
      setPreferred(id)
      toast.success('已保存，下一条消息使用所选模型')
    } catch { toast.error('无法保存模型偏好，请检查本机存储权限') }
  }
  const placeholder = loading ? '正在获取可用模型…' : failed ? '暂时无法刷新' : '请选择可用模型'
  return (
    <div className="sample-setting-row">
      <div>
        <p id="assistant-model-label" className="text-sm font-medium text-foreground">小满模型</p>
        <p className="mt-0.5 text-xs text-muted-foreground">每次进入设置自动刷新</p>
      </div>
      <div className="space-y-2">
        <div className="flex max-w-md items-center gap-2">
          <Select value={current?.id || ''} onValueChange={save} disabled={!active || loading || failed || !catalog}>
            <SelectTrigger aria-labelledby="assistant-model-label" aria-describedby="assistant-model-state" className="min-w-0 flex-1">
              <SelectValue placeholder={placeholder} />
            </SelectTrigger>
            <SelectContent>
              {catalog?.items.map(item => (
                <SelectItem key={item.id} value={item.id}>
                  {item.name}{item.version && !item.name.includes(item.version) ? ' · ' + item.version : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <Button type="button" size="sm" variant="outline" className="shrink-0" aria-label="刷新模型列表"
            disabled={loading} onClick={() => setRefresh(n => n + 1)}>
            <RefreshCw aria-hidden="true" className={loading ? 'motion-safe:animate-spin' : ''}/>刷新
          </Button>
        </div>
        <p role="status" id="assistant-model-state" className="text-xs text-muted-foreground">
          {loading ? '正在核对最新模型名称…' : failed ? '模型列表刷新失败，已保留原选择，请重试。'
            : !current ? (selected ? '原模型已不可用，请重新选择。' : '系统默认模型不可用，请选择模型。')
            : '仅对本机当前账号和账套生效。工作台与随行助手共用，已发送的消息不受影响。'}
        </p>
      </div>
    </div>
  )
}

export default function AssistantModelSetting() {
  const generation = useAuthStore(s => s.sessionGeneration)
  const user = useAuthStore(s => s.user?.id)
  const company = useCompanyStore(s => s.companyId)
  const base = useSyncExternalStore(subscribeApiClientBaseURL, getApiClientBaseURL)
  const storageKey = assistantModelKey()
  return storageKey ? <ModelPicker key={JSON.stringify([generation,user,company,base])} storageKey={storageKey} /> : null
}
