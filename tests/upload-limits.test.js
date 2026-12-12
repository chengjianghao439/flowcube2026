const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const { createRequire } = require('node:module')
const path = require('node:path')
const backendRequire = createRequire(path.resolve(__dirname, '../backend/package.json'))
const express = backendRequire('express')
const handlerPath = path.resolve(__dirname, '../backend/src/middleware/errorHandler.js')
const handlerModule = { exports: {} }
const handlerRequire = createRequire(handlerPath)
vm.runInNewContext(fs.readFileSync(handlerPath, 'utf8'), {
  module: handlerModule, process,
  require: name => {
    if (name === '../utils/logger') return { warn() {}, error() {} }
    if (name === '../config/env') return { env: { NODE_ENV: 'test' } }
    if (name === '../utils/errorTracking') return { initializeErrorTracking() {}, captureUnexpectedError() {} }
    return handlerRequire(name)
  },
}, { filename: handlerPath })

const { offlineRouteAccess } = require('./helpers/offlineRouteAccess')
const { PERMISSIONS } = require('../backend/src/constants/permissions')
for (const [moduleName, endpoint, mime, permission] of [
  ['import', '/products', 'text/csv', PERMISSIONS.IMPORT_PRODUCT_EXECUTE],
  ['import', '/stock', 'text/csv', PERMISSIONS.IMPORT_STOCK_EXECUTE],
  ['import', '/customers', 'text/csv', PERMISSIONS.CUSTOMER_CREATE],
  ['import', '/price-list-items', 'text/csv', PERMISSIONS.PRICE_LIST_UPDATE],
  ['import', '/suppliers', 'text/csv', PERMISSIONS.SUPPLIER_CREATE],
  ['settings', '/logo', 'image/png', PERMISSIONS.SETTINGS_UPDATE],
]) {
  test(`${moduleName}${endpoint}: accepts a file and rejects unexpected multipart fields`, async () => {
    const filename = path.resolve(__dirname, `../backend/src/modules/${moduleName}/${moduleName}.routes.js`)
    const routeRequire = createRequire(filename)
    const module = { exports: {} }
    const grants = [permission]
    const { auth, session, headers } = offlineRouteAccess(grants)
    vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
      module, require: (name) => {
        if (name === '../../middleware/auth') return auth
        if (name === '../../middleware/pdaSession') return session
        if (name.endsWith('.controller')) return new Proxy({}, { get: () => (req, res) => res.json({ size: req.file?.size }) })
        return routeRequire(name)
      },
    }, { filename })
    const app = express()
    app.use(module.exports)
    app.use(handlerModule.exports)
    const server = app.listen(0, '127.0.0.1')
    await new Promise(resolve => server.once('listening', resolve))
    try {
      const url = `http://127.0.0.1:${server.address().port}${endpoint}`
      const valid = new FormData()
      valid.append('file', new Blob(['sample'], { type: mime }), 'sample')
      const accepted = await fetch(url, { method: 'POST', headers, body: valid })
      assert.equal(accepted.status, 200)
      assert.equal((await accepted.json()).size, 6)
      const unexpected = new FormData()
      unexpected.append('a[10]', 'unused')
      unexpected.append('file', new Blob(['sample'], { type: mime }), 'sample')
      const rejected = await fetch(url, { method: 'POST', headers, body: unexpected })
      assert.equal(rejected.status, 400)
      assert.equal((await rejected.json()).code, 'LIMIT_FIELD_COUNT')
      const duplicate = new FormData()
      duplicate.append('file', new Blob(['first'], { type: mime }), 'first')
      duplicate.append('file', new Blob(['second'], { type: mime }), 'second')
      const tooMany = await fetch(url, { method: 'POST', headers, body: duplicate })
      assert.equal(tooMany.status, 400)
      assert.equal((await tooMany.json()).code, 'LIMIT_FILE_COUNT')
      grants.length = 0
      const denied = await fetch(url, { method: 'POST', headers, body: valid })
      assert.equal(denied.status, 403)
      assert.equal((await denied.json()).code, 'PERMISSION_DENIED')
    } finally {
      await new Promise(resolve => server.close(resolve))
    }
  })
}
