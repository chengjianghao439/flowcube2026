'use strict'

const assert = require('node:assert/strict')
const { builtinLayout } = require('../../backend/src/modules/print-templates/builtin-layouts')
const { getLabelZplFromDefaultTemplate } = require('../../backend/src/modules/print-jobs/labelZplTemplate')

// 只在 smokeTestKit 已核对的独立测试库中运行。删除、改型和并发写入只针对本例新建的行。
module.exports = async function checkPrintTemplateLifecycle({ pool, http }, token, code) {
  const api = '/api/print-templates'
  const [original] = await pool.query('SELECT id, is_default, updated_at FROM print_templates WHERE type IN (1,2,8)')
  const created = new Set()
  const name = suffix => `${code}-${suffix}`
  const sale = { type: 1, paperSize: 'A4', layout: builtinLayout(1) }
  const label = { type: 8, paperSize: 'thermal75', layout: builtinLayout(8) }
  async function post(json) {
    const r = await http.post(api, { token, json })
    if (r.ok) created.add(r.data.data.id)
    return r
  }
  const read = async id => (await http.get(`${api}/${id}`, { token })).data.data
  const put = (id, json) => http.put(`${api}/${id}`, { token, json })
  const choose = id => http.post(`${api}/${id}/default`, { token, json: {} })
  const remove = id => http.delete(`${api}/${id}`, { token })
  const defaults = async type => (await pool.query('SELECT id FROM print_templates WHERE type=? AND is_default=1 ORDER BY id', [type]))[0].map(r => r.id)
  const check = async (label, fn) => {
    try { await fn() } catch (e) { throw new Error(`${label} · ${e.message}`, { cause: e }) }
  }
  try {
    await check('模板编号必须是有效正整数', async () => {
      assert.equal((await http.get(`${api}/not-a-template`, { token })).status, 400)
      assert.equal((await choose('0')).status, 400)
      assert.equal((await remove('9007199254740992')).status, 400)
    })
    await check('拒绝没有有效内容的单据及超出纸面的标签', async () => {
      const line = sale.layout.elements.find(el => el.type === 'divider')
      for (const elements of [[], [line], [{ ...sale.layout.elements[0], width: 0 }]]) {
        const r = await post({ ...sale, name: name('empty'), layout: { elements } })
        assert.equal(r.status, 400)
        assert.equal(r.data.code, 'PRINT_DOCUMENT_LAYOUT_INVALID')
      }
      for (const bad of [
        { canvasWidthMm: 58 }, { canvasHeightMm: 40 },
        { elements: [{ ...label.layout.elements[0], height: 1 }] },
        { elements: [{ ...label.layout.elements[1], x: -1 }] },
        { elements: [{ ...label.layout.elements[1], x: 74 }] },
      ]) {
        const r = await post({ ...label, name: name('bounds'), layout: { ...label.layout, ...bad } })
        assert.equal(r.status, 400)
      }
      assert.equal((await post({ ...sale, name: '  ' })).status, 400)
      assert.equal((await post({ ...sale, name: name('paper'), paperSize: 'thermal58' })).status, 400)
    })
    const before = await defaults(8)
    const raw = { format: 'zpl', body: '  ^XA^FO50,50^FDKEEP-BODY^FS^XZ\n' }
    const r = await post({ ...label, name: name('raw'), paperSize: 'thermal58', layout: raw })
    assert.equal(r.status, 201)
    const rawId = r.data.data.id
    const canvas = await post({ ...label, name: name('other') })
    assert.equal(canvas.status, 201)
    const other = canvas.data.data.id
    await check('保存不切换默认，旧指令不被画布覆盖', async () => {
      const expected = before.length ? before : [rawId]
      assert.deepEqual(await defaults(8), expected)
      const a = await read(rawId)
      assert.ok(a.revision)
      assert.equal((await put(rawId, { ...a, ...label })).status, 409)
      assert.equal((await put(rawId, { name: name('rename'), revision: a.revision, type: 8 })).status, 200)
      const b = await read(rawId)
      assert.equal(b.paperSize, 'thermal58')
      assert.deepEqual(b.layout, raw)
      assert.deepEqual(await defaults(8), expected)
      assert.equal((await choose(rawId)).status, 200)
      assert.deepEqual(await defaults(8), [rawId])
      assert.match(await getLabelZplFromDefaultTemplate(8, {}), /KEEP-BODY/)
      assert.equal((await remove(rawId)).status, 409)
    })
    await check('禁止改型、重复新建、未带版本及过期覆盖', async () => {
      const item = await read(other)
      assert.equal((await put(other, { ...item, ...sale })).status, 409)
      assert.equal((await read(other)).type, 8)
      assert.equal((await put(other, { ...item, name: name('stale'), revision: undefined })).status, 409)
      const saves = await Promise.all(['A', 'B'].map(s => put(other, { ...item, name: name(s) })))
      assert.deepEqual(saves.map(s => s.status).sort(), [200, 409])
      const saved = await read(other)
      assert.equal(saves.find(s => s.status === 200).data.data.revision, saved.revision)
      assert.notEqual(saved.revision, item.revision)
      assert.equal(saves.find(s => s.status === 409).data.code, 'PRINT_TEMPLATE_REVISION_CONFLICT')
      assert.equal((await put(other, { ...saved, name: name('next') })).status, 200)
      assert.deepEqual(await defaults(8), [rawId])
      const twins = await Promise.all([name('one'), `  ${name('one')}  `].map(n => post({ ...sale, name: n })))
      assert.deepEqual(twins.map(t => t.status).sort(), [201, 409])
      const id = twins.find(t => t.status === 201).data.data.id
      assert.equal((await choose(id)).status, 200)
      assert.equal((await remove(id)).status, 409)
      assert.deepEqual(await defaults(1), [id])
    })
    await check('异常行隔离，可安全重置或移除', async () => {
      const [bad] = await pool.query('INSERT INTO print_templates(name,type,paper_size,layout_json) VALUES (?,8,?,?)',
        [name('broken'), 'thermal75', '{"elements":[]}'])
      created.add(bad.insertId)
      // 模拟旧库唯一勾选的默认模板损坏，另一张可用模板为本次创建的旧指令。
      await pool.query('UPDATE print_templates SET is_default=0, updated_at=DATE_ADD(NOW(), INTERVAL 1 MINUTE) WHERE id=?', [rawId])
      await pool.query('UPDATE print_templates SET is_default=1 WHERE id=?', [bad.insertId])
      const list = await http.get(api, { token })
      assert.equal(list.status, 200)
      assert.ok(list.data.data.some(t => t.id === rawId && t.isDefault && !t.invalidReason))
      const output = await getLabelZplFromDefaultTemplate(8, {})
      assert.ok(output?.includes('KEEP-BODY'), '标签入队须与模板列表使用同一张可用模板，不能出空白标签')
      assert.deepEqual(await defaults(8), [bad.insertId], '读取不改写旧库')
      const invalid = list.data.data.find(t => t.id === bad.insertId)
      assert.ok(invalid.invalidReason && invalid.revision)
      assert.ok(!invalid.layout)
      assert.equal((await choose(invalid.id)).status, 400)
      assert.equal((await put(invalid.id, { ...invalid, ...label, repair: true })).status, 200)
      assert.deepEqual((await read(invalid.id)).layout, label.layout)
      assert.deepEqual(await defaults(8), [rawId])
      await pool.query('UPDATE print_templates SET layout_json = ? WHERE id=?', ['{"elements":[]}', invalid.id])
      assert.equal((await remove(invalid.id)).status, 200)
    })
    await check('并发设默认后只能有一个，删除需先切换', async () => {
      const result = await Promise.all([choose(other), choose(rawId)])
      assert.ok(result.every(r => r.status === 200))
      assert.equal((await defaults(8)).length, 1)
      assert.equal((await choose(other)).status, 200)
      assert.equal((await remove(rawId)).status, 200)
      assert.deepEqual(await defaults(8), [other])
    })
  } finally {
    if (created.size) await pool.query('DELETE FROM print_templates WHERE id IN (?)', [[...created]])
    if (original.length) {
      const saved = original.filter(r => r.is_default).map(r => r.id)
      const times = original.map(() => 'WHEN ? THEN ?').join(' ')
      await pool.query(`UPDATE print_templates SET is_default=(id IN (?)), updated_at=CASE id ${times} END WHERE id IN (?)`,
        [saved.length ? saved : [0], ...original.flatMap(r => [r.id, r.updated_at]), original.map(r => r.id)])
    }
  }
}
