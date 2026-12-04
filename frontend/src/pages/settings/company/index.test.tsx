// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router-dom'
import { beforeEach, expect, test, vi } from 'vitest'
import userEvent from '@testing-library/user-event'
import { getByRole, getByLabelText, queryByRole, screen } from '@testing-library/dom'
import CompanyInfoPage from './index'
import type { SettingItem } from '@/api/settings'

const state = vi.hoisted(() => ({
  editable: true,
  items: [] as SettingItem[],
  update: vi.fn(),
}))

vi.mock('@/hooks/usePermission', () => ({
  usePermission: () => ({ can: () => state.editable }),
}))
vi.mock('@/hooks/useWarehouses', () => ({
  useWarehousesActive: () => ({
    data: [
      { id: 1, name: '深圳主仓', code: 'SZ01', isActive: 1 },
      { id: 2, name: '杭州分仓', code: 'HZ01', isActive: 1 },
    ],
  }),
}))
vi.mock('@/api/settings', () => ({
  getSettingsApi: async () => ({ list: state.items, map: {} }),
  getLogoApi: async () => ({ url: '', updatedAt: null }),
  updateSettingsApi: (body: Record<string, string>) => state.update(body),
  uploadLogoApi: vi.fn(),
}))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

beforeEach(() => {
  state.editable = true
  state.items = [
    { key_name: 'company_name', value: '极序供应链有限公司', label: '企业名称', type: 'text', remark: null },
    { key_name: 'company_phone', value: '400-800-8899', label: '联系电话', type: 'text', remark: null },
    { key_name: 'company_bank_name', value: '招商银行深圳分行', label: '开户银行', type: 'text', remark: null },
    { key_name: 'default_warehouse', value: '1', label: '默认仓库', type: 'warehouse', remark: '开单默认选中的仓库' },
    { key_name: 'price_rate_a', value: '15', label: 'A级客户加价率（%）', type: 'number', remark: null },
    { key_name: 'code_prefix_sale', value: 'SL', label: '销售单前缀', type: 'text', remark: null },
    { key_name: 'company_logo', value: 'image-value', label: '图片', type: 'image', remark: null },
    { key_name: 'company_logo_updated_at', value: 'timestamp-value', label: '更新时间', type: 'timestamp', remark: null },
  ]
  state.update.mockReset().mockImplementation(async (body: Record<string, string>) => {
    state.items = state.items.map(item =>
      Object.hasOwn(body, item.key_name) ? { ...item, value: body[item.key_name] } : item,
    )
    return null
  })
})

async function mount() {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  await act(async () => {
    root.render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <CompanyInfoPage />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await new Promise(resolve => setTimeout(resolve, 25))
  })
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 15))
  })
  return {
    host,
    user: userEvent.setup(),
    close: () => {
      act(() => root.unmount())
      qc.clear()
      host.remove()
    },
  }
}

test('公司信息与业务参数保存时仅提交托管字段，不携带单据编号和 Logo 独立项；有写权时查看态即可上传 Logo', async () => {
  const view = await mount()
  try {
    expect(view.host.textContent).toContain('深圳主仓')
    expect(view.host.textContent).not.toContain('销售单前缀')
    expect(getByRole(view.host, 'button', { name: '上传 Logo' })).toBeTruthy()

    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '编辑' }))
    })
    const rateInput = getByLabelText(view.host, 'A级客户加价率（%）')
    await act(async () => {
      await view.user.clear(rateInput)
      await view.user.type(rateInput, '18')
    })
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '保存修改' }))
    })
    expect(state.update).toHaveBeenCalledWith({
      company_name: '极序供应链有限公司',
      company_phone: '400-800-8899',
      company_bank_name: '招商银行深圳分行',
      default_warehouse: '1',
      price_rate_a: '18',
    })
    expect(queryByRole(view.host, 'button', { name: '保存修改' })).toBeNull()
  } finally {
    view.close()
  }
})

test('有未保存修改时取消编辑需二次确认，确认后恢复原值且不触发保存接口', async () => {
  const view = await mount()
  try {
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '编辑' }))
    })
    await act(async () => {
      await view.user.type(getByLabelText(view.host, '企业名称'), '未保存后缀')
    })
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '取消编辑' }))
    })
    // 弹出放弃确认框，点「继续编辑」保留草稿
    await act(async () => {
      await view.user.click(screen.getByRole('button', { name: '继续编辑' }))
    })
    expect((getByLabelText(view.host, '企业名称') as HTMLInputElement).value).toContain('未保存后缀')

    // 再次取消并确认放弃
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '取消编辑' }))
    })
    await act(async () => {
      await view.user.click(screen.getByRole('button', { name: '放弃修改' }))
    })
    expect(view.host.textContent).toContain('极序供应链有限公司')
    expect(view.host.textContent).not.toContain('未保存后缀')
    expect(state.update).not.toHaveBeenCalled()
  } finally {
    view.close()
  }
})

test('只读权限账号仅可查看公司信息与业务参数，不显示编辑和 Logo 上传入口', async () => {
  state.editable = false
  const view = await mount()
  try {
    expect(view.host.textContent).toContain('极序供应链有限公司')
    expect(view.host.textContent).toContain('深圳主仓')
    expect(queryByRole(view.host, 'button', { name: '编辑' })).toBeNull()
    expect(queryByRole(view.host, 'button', { name: /上传 Logo|更换 Logo/ })).toBeNull()
    expect(view.host.querySelector('input')).toBeNull()
    expect(view.host.querySelector('.desktop-page-description')?.textContent).toBe('当前账号无修改权限。')
  } finally {
    view.close()
  }
})

test('页头说明随查看 / 编辑 / 未保存状态切换，无改动可直接取消回到用途说明', async () => {
  const view = await mount()
  const caption = () => view.host.querySelector('.desktop-page-description')
  try {
    expect(caption()?.textContent).toBe('维护企业工商、联系、开票资料、公司 Logo 及默认仓库与加价比例。')
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '编辑' }))
    })
    expect(caption()?.textContent).toBe('正在编辑企业资料与业务参数，保存后立即对全公司生效并回到查看状态。')
    // 无修改时取消编辑不弹窗，直接退出
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '取消编辑' }))
    })
    expect(caption()?.textContent).toBe('维护企业工商、联系、开票资料、公司 Logo 及默认仓库与加价比例。')

    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '编辑' }))
    })
    await act(async () => {
      await view.user.type(getByLabelText(view.host, '企业名称'), '改动')
    })
    expect(caption()?.textContent).toBe('有未保存的更改，关闭标签前请先保存。')
    await act(async () => {
      await view.user.click(getByRole(view.host, 'button', { name: '取消编辑' }))
    })
    await act(async () => {
      await view.user.click(screen.getByRole('button', { name: '放弃修改' }))
    })
    expect(caption()?.textContent).toBe('维护企业工商、联系、开票资料、公司 Logo 及默认仓库与加价比例。')
    expect(state.update).not.toHaveBeenCalled()
  } finally {
    view.close()
  }
})

test('Logo 上传输入框仅允许 PNG / JPEG / WebP，拒绝 SVG 防存储型 XSS', async () => {
  const view = await mount()
  try {
    const fileInput = view.host.querySelector('input[type="file"]') as HTMLInputElement | null
    expect(fileInput).not.toBeNull()
    expect(fileInput?.accept).toBe('.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp')
    expect(fileInput?.accept).not.toContain('svg')
    expect(view.host.textContent).not.toContain('SVG')
  } finally {
    view.close()
  }
})
