'use strict'
// Build-time smoke check after Dockerfile.backend strips non-runtime files
// (source maps, TS declarations, browser-only dist/web bundles).
const assert = require('node:assert/strict')

async function main() {
  const express = require('express')
  const mysql = require('mysql2/promise')
  const zod = require('zod')
  const Sentry = require('@sentry/node')
  const mammoth = require('mammoth')
  const ExcelJS = require('exceljs')
  const { PDFParse } = require('pdf-parse')

  assert.equal(typeof express, 'function')
  assert.equal(typeof mysql.createPool, 'function')
  assert.equal(typeof zod.z.object, 'function')
  assert.equal(typeof Sentry.init, 'function')
  assert.equal(typeof mammoth.extractRawText, 'function')
  assert.equal(typeof PDFParse, 'function')

  // Verify ExcelJS Node.js runtime works end-to-end without browser dist/ bundles.
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('check')
  ws.addRow(['ok', 1])
  const buf = Buffer.from(await wb.xlsx.writeBuffer())
  assert.ok(buf.length > 0)
  const wbRead = new ExcelJS.Workbook()
  await wbRead.xlsx.load(buf)
  assert.equal(wbRead.worksheets[0].getRow(1).getCell(1).value, 'ok')

  console.log('Runtime dependencies verified: express, mysql2, zod, sentry, mammoth, exceljs, pdf-parse')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
