// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, test } from 'vitest'
import PdaPageTransition from './PdaPageTransition'
import {
  getPdaRouteDepth,
  resolvePdaTransitionDirection,
} from '@/lib/pdaTransition'

test('getPdaRouteDepth 正确区分登录页、工作台、一级功能页与作业/设置下级页', () => {
  expect(getPdaRouteDepth('/pda/login')).toBe(0)
  expect(getPdaRouteDepth('/pda')).toBe(1)
  expect(getPdaRouteDepth('/pda/')).toBe(1)
  expect(getPdaRouteDepth('/pda/picking')).toBe(2)
  expect(getPdaRouteDepth('/pda/settings')).toBe(2)
  expect(getPdaRouteDepth('/pda/bind')).toBe(2)
  expect(getPdaRouteDepth('/pda/bind', '?from=settings')).toBe(3)
  expect(getPdaRouteDepth('/pda/bind', '', { from: '/pda/settings' })).toBe(3)
  expect(getPdaRouteDepth('/pda/task/42')).toBe(3)
  expect(getPdaRouteDepth('/pda/sale-return/9/receive')).toBe(3)
})

test('resolvePdaTransitionDirection 自动识别前进、返回与显式方向', () => {
  expect(
    resolvePdaTransitionDirection({ pathname: '/pda' }, { pathname: '/pda/picking' }, 'PUSH'),
  ).toBe('forward')

  expect(
    resolvePdaTransitionDirection({ pathname: '/pda/picking' }, { pathname: '/pda/task/10' }, 'PUSH'),
  ).toBe('forward')

  expect(
    resolvePdaTransitionDirection({ pathname: '/pda/task/10' }, { pathname: '/pda/picking' }, 'PUSH'),
  ).toBe('back')

  expect(
    resolvePdaTransitionDirection(
      { pathname: '/pda/settings' },
      { pathname: '/pda/bind', search: '?from=settings' },
      'PUSH',
    ),
  ).toBe('forward')

  expect(
    resolvePdaTransitionDirection(
      { pathname: '/pda/bind', search: '?from=settings' },
      { pathname: '/pda/settings' },
      'PUSH',
    ),
  ).toBe('back')

  expect(
    resolvePdaTransitionDirection({ pathname: '/pda/picking' }, { pathname: '/pda' }, 'POP'),
  ).toBe('back')

  expect(
    resolvePdaTransitionDirection({ pathname: '/pda/login' }, { pathname: '/pda' }, 'POP'),
  ).toBe('forward')

  expect(
    resolvePdaTransitionDirection(
      { pathname: '/pda/picking' },
      { pathname: '/pda/inbound', state: { pdaTransition: 'fade' } },
      'PUSH',
    ),
  ).toBe('fade')
})

test('PdaPageTransition 按方向挂载对应进入动画类', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  try {
    await act(async () => {
      root.render(
        <PdaPageTransition transitionKey="/pda" direction="none">
          <div>WORKBENCH</div>
        </PdaPageTransition>,
      )
    })
    expect(host.querySelector('.pda-page-enter-forward')).toBeNull()

    await act(async () => {
      root.render(
        <PdaPageTransition transitionKey="/pda/picking" direction="forward">
          <div>PICKING</div>
        </PdaPageTransition>,
      )
    })
    expect(host.querySelector('.pda-page-enter-forward')).not.toBeNull()
    expect(host.textContent).toContain('PICKING')

    await act(async () => {
      root.render(
        <PdaPageTransition transitionKey="/pda" direction="back">
          <div>WORKBENCH</div>
        </PdaPageTransition>,
      )
    })
    expect(host.querySelector('.pda-page-enter-back')).not.toBeNull()
    expect(host.textContent).toContain('WORKBENCH')
  } finally {
    await act(async () => root.unmount())
    host.remove()
  }
})
