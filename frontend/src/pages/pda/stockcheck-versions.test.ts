import { expect, test } from 'vitest'
import { expectedScanVersion, scanVersions } from './stockcheck-versions'

test('逐箱快照不区分条码大小写，沿用打开时的正式版本，优先于整品零盘', () => {
  const scan = { barcode: 'iAb123', formalVersion: 'box-1' }
  const versions = scanVersions([{ productId: 7, actualQty: 0, scans: [scan] }])
  scan.formalVersion = 'box-2'
  expect(expectedScanVersion(versions, { barcode: 'IaB123', productId: 7, locationMismatch: true })).toBe('box-1')
})

test('没有逐箱记录和已核对库位时，只有异位箱且整品已明确盘零才传 zero', () => {
  const versions = scanVersions([
    { productId: 7, actualQty: 0, scans: [] },
    { productId: 8, actualQty: null, scans: [] },
    { productId: 9, actualQty: 2, scans: [] },
  ])
  const box = { barcode: 'I123', productId: 7, locationMismatch: true }
  expect(expectedScanVersion(versions, box)).toBe('zero')
  expect(expectedScanVersion(versions, { ...box, locationMismatch: false })).toBeUndefined()
  expect(expectedScanVersion(versions, { ...box, productId: 8 })).toBeUndefined()
  expect(expectedScanVersion(versions, { ...box, productId: 9 })).toBeUndefined()
})

test('原位盘零后登记盘盈或另一库位仍未盘，按打开时原位识别已核空的异位箱', () => {
  const countedLocationIds = [20]
  const versions = scanVersions([
    { productId: 7, actualQty: 1, countedLocationIds, scans: [] },
    { productId: 8, actualQty: null, countedLocationIds: [20, 0], scans: [] },
  ])
  countedLocationIds.push(30)
  const box = { barcode: 'I123', productId: 7, locationMismatch: true, expectedLocationId: 20 }
  expect(expectedScanVersion(versions, box)).toBe('zero')
  expect(expectedScanVersion(versions, { ...box, locationMismatch: false })).toBeUndefined()
  expect(expectedScanVersion(versions, { ...box, expectedLocationId: 30 })).toBeUndefined()
  expect(expectedScanVersion(versions, { ...box, expectedLocationId: null })).toBeUndefined()
  expect(expectedScanVersion(versions, { ...box, productId: 8 })).toBe('zero')
  expect(expectedScanVersion(versions, { ...box, productId: 8, expectedLocationId: null })).toBe('zero')
})
