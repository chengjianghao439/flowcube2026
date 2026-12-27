import { expect, test } from 'vitest'
import { routePatterns, routeRegistry } from './routeDefinitions'
import { PERMISSIONS } from '@/lib/permission-codes'

test('成套配件已并入商品管理菜单，/kits 保留直链且 /products/kit/:id 复用统一商品表单', () => {
  const entry = routeRegistry.find(r => r.path === '/kits')
  expect(entry).toMatchObject({ title: '成套配件', permission: PERMISSIONS.PRODUCT_VIEW, componentKey: 'KitsPage', keepAlive: true, tabIdentity: { kind: 'pathname' } })
  expect(entry?.nav).toBeUndefined()
  const kitForm = routePatterns.find(r => r.pattern.test('/products/kit/12'))
  expect(kitForm).toMatchObject({ permission: PERMISSIONS.PRODUCT_VIEW, componentKey: 'ProductFormPage', keepAlive: true, listPath: '/products' })
  expect(kitForm?.title('/products/kit/12')).toBe('成套商品 #12')
})
