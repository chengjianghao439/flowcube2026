'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { protectedReleases, afterRelease } = require('../scripts/release-image-retention.cjs')

const current = 'a'.repeat(40), previous = 'b'.repeat(40), other = 'c'.repeat(40)
function released(version, commit, day) {
  return {
    tag_name: 'v' + version, target_commitish: commit, draft: false, prerelease: false,
    body: '<!-- flowcube-windows ' + commit + ' ' + 'f'.repeat(64) + ' -->',
    published_at: '2026-12-0' + day + 'T00:00:00Z',
  }
}
const app = released('1.2.0', current, 4)
const last = released('1.1.0', previous, 3)
const refs = [current + '\trefs/heads/main', current + '\trefs/tags/v1.2.0',
  other + '\trefs/tags/v1.1.0', previous + '\trefs/tags/v1.1.0^{}'].join('\n')
const select = (rows, remote = refs) => protectedReleases(rows, app.tag_name, current, remote)

test('按正式发布时间排序，忽略草稿和预发布，附注标签核对实际提交', () => {
  assert.deepEqual(select([
    { ...released('1.3.0', other, 6), draft: true }, last,
    { ...released('1.2.1', other, 5), prerelease: true }, released('1.0.0', other, 2), app,
  ]), { current, previous })
})

test('主线、标签或正式版凭据不符，上一版不明确时拒绝清理', () => {
  for (const releases of [
    [app], [app, { ...last, body: '' }], [app, { ...last, target_commitish: other }],
    [app, { ...last, published_at: null }], [app, last, released('1.0.1', other, 3)],
    [last, released('1.2.1', other, 5), app], [app, { ...last, body: last.body + last.body }],
  ]) assert.throws(() => select(releases))
  for (const remote of [refs.replace(current, other), refs.replace(previous, other), refs.replace('tags/v1.2.0', 'tags/other')]) {
    assert.throws(() => select([app, last], remote))
  }
})

test('单独运行没有本次验收依据，禁止连接服务器', async () => {
  await assert.rejects(afterRelease({ GITHUB_SHA: current }), /缺少本次发布验收/)
})
