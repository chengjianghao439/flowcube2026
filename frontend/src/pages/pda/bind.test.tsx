// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { fireEvent, getByLabelText, getByRole, queryByRole } from '@testing-library/dom'
import userEvent from '@testing-library/user-event'
import { expect, test, vi } from 'vitest'
import PdaBindPage from './bind'
import { ensureDeviceSession } from '@/api/pda-session'
import { clearDeviceBinding, initDeviceBinding, saveDeviceCredential, saveDeviceSession } from '@/lib/pdaDeviceBinding'

vi.mock('@/api/pda-session', () => ({ ensureDeviceSession: vi.fn() }))

test('统一由底栏扫码或输入二维码内容绑定，误填二维码不会发起绑定且不再展示重复设备码录入卡', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const user = userEvent.setup()
  try {
    await act(async () => root.render(<MemoryRouter><PdaBindPage /></MemoryRouter>))
    expect(queryByRole(host, 'button', { name: '输入设备码与密钥' })).toBeNull()
    await act(async () => { await user.click(getByRole(host, 'button', { name: '输入二维码内容' })) })
    const qr = getByLabelText<HTMLInputElement>(host, '输入二维码内容')
    expect(qr.type).toBe('password')
    await act(async () => { await user.type(qr, 'SYNTHETIC-INVALID-QR{Enter}') })
    expect(host.textContent).toContain('这不是设备绑定二维码')
    expect(qr.value).toBe('')
    expect(ensureDeviceSession).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})

test('换绑取票未完成时显示已保存的新设备信息，不继续显示旧设备票据', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  await initDeviceBinding()
  await clearDeviceBinding()
  await saveDeviceCredential('原设备夹具', 'old-key-fixture')
  await saveDeviceSession({ token: 'old-ticket-fixture', warehouseId: 1, expiresAt: null, scopes: [] })
  vi.mocked(ensureDeviceSession).mockResolvedValueOnce(null)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const user = userEvent.setup()
  try {
    await act(async () => root.render(<MemoryRouter><PdaBindPage /></MemoryRouter>))
    expect(host.textContent).not.toContain('输入二维码内容')
    await act(async () => { await user.click(getByRole(host, 'button', { name: '更换绑定' })) })
    await act(async () => { await user.click(getByRole(host, 'button', { name: '输入二维码内容' })) })
    const qr = getByLabelText<HTMLInputElement>(host, '输入二维码内容')
    expect(qr.type).toBe('password')
    const payload = JSON.stringify({ t: 'flowcube-pda-bind', code: '新设备夹具', secret: 'new-key-fixture' })
    await act(async () => {
      fireEvent.change(qr, { target: { value: payload } })
      fireEvent.keyDown(qr, { key: 'Enter' })
    })
    expect(qr.value).toBe('')
    expect(host.textContent).toContain('本机已保存设备信息')
    expect(host.textContent).toContain('新设备夹具')
    expect(host.textContent).not.toContain('原设备夹具')
    expect(host.textContent).toContain('连不上服务器，无需重新扫码')
  } finally {
    await act(async () => root.unmount())
    await clearDeviceBinding()
    host.remove()
  }
})

test('从系统设置进入设备绑定时返回按钮和实体返回键均回到系统设置，直接进入则回工作台', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  const user = userEvent.setup()
  try {
    // 从系统设置进入
    await act(async () => {
      root.render(
        <MemoryRouter key="from-settings-btn" initialEntries={['/pda/bind?from=settings']}>
          <Routes>
            <Route path="/pda/bind" element={<PdaBindPage />} />
            <Route path="/pda/settings" element={<div>SETTINGS_PAGE</div>} />
            <Route path="/pda" element={<div>WORKBENCH_PAGE</div>} />
          </Routes>
        </MemoryRouter>,
      )
    })
    const backToSettings = getByRole(host, 'button', { name: '← 系统设置' })
    await act(async () => { await user.click(backToSettings) })
    expect(host.textContent).toContain('SETTINGS_PAGE')

    // 实体返回键在从系统设置进入时也回到系统设置
    await act(async () => {
      root.render(
        <MemoryRouter key="from-settings-hw" initialEntries={['/pda/bind?from=settings']}>
          <Routes>
            <Route path="/pda/bind" element={<PdaBindPage />} />
            <Route path="/pda/settings" element={<div>SETTINGS_PAGE</div>} />
          </Routes>
        </MemoryRouter>,
      )
    })
    const hardwareBack = new CustomEvent('pda:hardware-back', { cancelable: true })
    await act(async () => { window.dispatchEvent(hardwareBack) })
    expect(hardwareBack.defaultPrevented).toBe(true)
    expect(host.textContent).toContain('SETTINGS_PAGE')

    // 直接从工作台或拦截页进入时返回工作台
    await act(async () => {
      root.render(
        <MemoryRouter key="from-workbench" initialEntries={['/pda/bind']}>
          <Routes>
            <Route path="/pda/bind" element={<PdaBindPage />} />
            <Route path="/pda/settings" element={<div>SETTINGS_PAGE</div>} />
            <Route path="/pda" element={<div>WORKBENCH_PAGE</div>} />
          </Routes>
        </MemoryRouter>,
      )
    })
    const backToWorkbench = getByRole(host, 'button', { name: '← 工作台' })
    await act(async () => { await user.click(backToWorkbench) })
    expect(host.textContent).toContain('WORKBENCH_PAGE')
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})
