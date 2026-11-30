import { describe, expect, it } from 'vitest'
import { DOMAIN_LABELS, RISK_TIER_LABELS } from './xiaomanPermissions'

describe('xiaomanPermissions metadata', () => {
  it('provides clear Chinese labels for all risk tiers including R0-R3', () => {
    expect(RISK_TIER_LABELS.R0).toBeTruthy()
    expect(RISK_TIER_LABELS.R1).toBeTruthy()
    expect(RISK_TIER_LABELS.R2).toBeTruthy()
    expect(RISK_TIER_LABELS.R3).toBeTruthy()
  })

  it('covers core ERP business domains for dynamic /capabilities rendering', () => {
    for (const domain of ['sale', 'purchase', 'inventory', 'finance', 'accounting', 'warehouse', 'knowledge']) {
      expect(DOMAIN_LABELS[domain]).toBeTruthy()
    }
  })
})
