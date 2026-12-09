'use strict'

/**
 * PostCSS compatibility plugin for older Android PDA System WebView (< Chromium 111).
 *
 * Tailwind CSS v4 compiles color opacity modifiers (`bg-info/10`, `bg-primary/[0.04]`,
 * `bg-black/60`, `bg-amber-500/10`, `border-primary/20`, `ring-primary/40`, etc.) using
 * `color-mix(in oklab, ...)` guarded by `@supports (color: color-mix(in lab, red, red))`,
 * leaving a 100% opaque solid color as the fallback. Industrial Android PDAs often ship
 * with System WebView < 111 (no `color-mix()` support), which causes translucent badges,
 * stat cards, scanner bars, and dialog backdrops to collapse into solid color blocks.
 *
 * This plugin rewrites those non-@supports fallbacks into standard CSS Color 4 alpha
 * syntax (`hsl(var(--token) / 0.1)` or `rgba(r, g, b, 0.6)`), supported since Chromium 66,
 * while keeping `@supports` rules untouched for modern Chromium/Electron parity.
 */

const DIRECT_HSL_VAR_RE = /^color-mix\(\s*in\s+(?:oklab|lab|srgb)\s*,\s*hsl\(\s*(var\(--[a-zA-Z0-9_-]+\))\s*\)\s+([\d.]+)%\s*,\s*transparent\s*\)$/i
const NESTED_SHADOW_HSL_VAR_RE = /^color-mix\(\s*in\s+(?:oklab|lab|srgb)\s*,\s*color-mix\(\s*in\s+(?:oklab|lab|srgb)\s*,\s*hsl\(\s*(var\(--[a-zA-Z0-9_-]+\))\s*\)\s+([\d.]+)%\s*,\s*transparent\s*\)\s+var\(--tw-shadow-alpha\)\s*,\s*transparent\s*\)$/i
const BW_VAR_RE = /^color-mix\(\s*in\s+(?:oklab|lab|srgb)\s*,\s*var\(--color-(black|white)\)\s+([\d.]+)%\s*,\s*transparent\s*\)$/i
const HEX_RE = /^color-mix\(\s*in\s+(?:oklab|lab|srgb)\s*,\s*#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\s+([\d.]+)%\s*,\s*transparent\s*\)$/i

function percentToAlpha(pctStr) {
  const n = Number.parseFloat(pctStr)
  if (!Number.isFinite(n) || n < 0 || n > 100) return null
  return String(Number((n / 100).toFixed(6)))
}

function hexToRgb(hex) {
  if (hex.length === 3) {
    return [
      Number.parseInt(hex[0] + hex[0], 16),
      Number.parseInt(hex[1] + hex[1], 16),
      Number.parseInt(hex[2] + hex[2], 16),
    ]
  }
  if (hex.length === 6) {
    return [
      Number.parseInt(hex.slice(0, 2), 16),
      Number.parseInt(hex.slice(2, 4), 16),
      Number.parseInt(hex.slice(4, 6), 16),
    ]
  }
  return null
}

function downgradeColorMixToAlpha(rawValue) {
  const value = String(rawValue || '').trim()
  if (!value.includes('color-mix(')) return null

  let match = value.match(DIRECT_HSL_VAR_RE) || value.match(NESTED_SHADOW_HSL_VAR_RE)
  if (match) {
    const alpha = percentToAlpha(match[2])
    return alpha !== null ? `hsl(${match[1]} / ${alpha})` : null
  }

  match = value.match(BW_VAR_RE)
  if (match) {
    const alpha = percentToAlpha(match[2])
    if (alpha === null) return null
    const rgb = match[1].toLowerCase() === 'white' ? '255, 255, 255' : '0, 0, 0'
    return `rgba(${rgb}, ${alpha})`
  }

  match = value.match(HEX_RE)
  if (match) {
    const alpha = percentToAlpha(match[2])
    const rgb = hexToRgb(match[1])
    if (alpha === null || !rgb) return null
    return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`
  }

  return null
}

function isInsideColorMixSupports(node) {
  let cur = node.parent
  while (cur) {
    if (cur.type === 'atrule' && cur.name === 'supports' && cur.params.includes('color-mix')) {
      return true
    }
    cur = cur.parent
  }
  return false
}

function updateFallbackDecls(targetRule, supDecl, fallbackValue) {
  if (!targetRule || !Array.isArray(targetRule.nodes)) return
  for (const child of targetRule.nodes) {
    if (child.type === 'decl' && child.prop === supDecl.prop) {
      child.value = fallbackValue
    }
  }
}

function colorMixFallbackPlugin() {
  return {
    postcssPlugin: 'flowcube-color-mix-fallback',
    OnceExit(root, { Rule, Declaration }) {
      // 1. Rewrite sibling solid fallbacks paired with `@supports (color: color-mix(...))`
      root.walkAtRules('supports', (atRule) => {
        if (!atRule.params.includes('color-mix')) return

        if (atRule.parent && atRule.parent.type === 'rule') {
          atRule.each((child) => {
            if (child.type !== 'decl') return
            const fallback = downgradeColorMixToAlpha(child.value)
            if (fallback) updateFallbackDecls(atRule.parent, child, fallback)
          })
          return
        }

        const prev = atRule.prev()
        atRule.each((innerRule) => {
          if (innerRule.type !== 'rule') return
          const downgraded = []
          innerRule.each((child) => {
            if (child.type !== 'decl') return
            const fallback = downgradeColorMixToAlpha(child.value)
            if (fallback) downgraded.push({ decl: child, fallback })
          })
          if (!downgraded.length) return

          if (prev && prev.type === 'rule' && prev.selector === innerRule.selector) {
            for (const { decl, fallback } of downgraded) {
              updateFallbackDecls(prev, decl, fallback)
            }
          } else {
            // Merged selector (e.g. `.bg-background,.bg-background\/50`) or non-adjacent fallback:
            // emit a targeted fallback rule right before `@supports` so the opaque base class stays intact.
            const fallbackRule = new Rule({ selector: innerRule.selector })
            for (const { decl, fallback } of downgraded) {
              fallbackRule.append(new Declaration({ prop: decl.prop, value: fallback, important: decl.important }))
            }
            atRule.parent.insertBefore(atRule, fallbackRule)
          }
        })
      })

      // 2. Rewrite standalone `color-mix(..., transparent)` declarations outside `@supports`
      root.walkDecls((decl) => {
        if (!decl.value.includes('color-mix(')) return
        if (isInsideColorMixSupports(decl)) return
        const fallback = downgradeColorMixToAlpha(decl.value)
        if (fallback) {
          decl.value = fallback
        }
      })
    },
  }
}

colorMixFallbackPlugin.postcss = true
module.exports = colorMixFallbackPlugin
