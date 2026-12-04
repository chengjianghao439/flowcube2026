const assert = require('node:assert/strict')

// F12: dark blue button text intentionally gains AA contrast. Keep immutable
// v3 compiler goldens and approve only these nine exact, reviewed color slots.
const slots = [
  ['1280-dark', 'badge'], ['1280-dark', 'pda'], ['1280-dark', 'primary'],
  ['375-dark', 'badge'], ['375-dark', 'pda'], ['375-dark', 'primary'],
  ['1280-dark-hover-primary', 'primary'], ['1280-dark-hover-pda', 'pda'],
  ['1280-dark-focus-primary', 'primary'],
]
function baseF12Baseline(golden) {
  const updated = JSON.parse(JSON.stringify(golden))
  for (const [state, id] of slots) {
    assert.equal(updated[state]?.[id]?.color, 'rgb(15, 23, 42)', `Reviewed v3 color slot changed: ${state}/${id}`)
    updated[state][id].color = 'rgb(1, 2, 4)'
  }
  return updated
}

function applyDelta(base, changes, label) {
  const updated = JSON.parse(JSON.stringify(base))
  for (const { state, id, prop, expected, actual } of changes) {
    assert.equal(updated[state]?.[id]?.[prop], expected, `Reviewed ${label} slot changed: ${state}/${id}/${prop}`)
    updated[state][id][prop] = actual
  }
  return updated
}

// The immutable compiler golden remains untouched. Each reviewed design wave
// projects strictly over its exact prior baseline and fails loud on drift:
// - desktopChanges (v0.14.0): 96 reviewed light desktop material slots
// - v0154PdaChanges (v0.15.4): shared dark theme tokens, AA contrast & SummaryStrip grid
// - v0154DesktopChanges (v0.15.4): desktop dark theme scope, primary hover & SummaryStrip grid
const desktopChanges = require('../../tests/fixtures/frontend-style-desktop-0140-delta.json')
const v0154PdaChanges = require('../../tests/fixtures/frontend-style-v0154-pda-delta.json')
const v0154DesktopChanges = require('../../tests/fixtures/frontend-style-v0154-desktop-delta.json')

function legacyDesignBaseline(golden) {
  return applyDelta(baseF12Baseline(golden), v0154PdaChanges, 'v0.15.4 PDA/shared')
}

function designBaseline(golden) {
  const desktop0140 = applyDelta(baseF12Baseline(golden), desktopChanges, 'desktop')
  return applyDelta(desktop0140, v0154DesktopChanges, 'v0.15.4 desktop')
}

module.exports = { designBaseline, legacyDesignBaseline, baseF12Baseline }
