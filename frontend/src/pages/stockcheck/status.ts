import type { StatusTone } from '@/lib/statusTone'

export const STATUS_TONE: Record<number, StatusTone> = {
  0: 'draft', 1: 'active', 2: 'success', 3: 'danger', 4: 'warning', 5: 'info',
}

export const STATUS_OPTIONS = [
  { value: '', label: '全部盘点单' },
  { value: '0', label: '草稿' },
  { value: '1', label: '进行中' },
  { value: '4', label: '待审批' },
  { value: '5', label: '待落账' },
  { value: '2', label: '已完成' },
  { value: '3', label: '已取消' },
]
