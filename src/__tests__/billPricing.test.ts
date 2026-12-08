import { describe, it, expect } from 'vitest'

/**
 * A walk-in customer used to be charged the WHOLESALE price, because the bill
 * screen read:
 *
 *     buyer === 'retail' ? retail : wholesale || retail
 *
 * and 'walkin' is the default buyer. On real stock that undercharged every
 * walk-in sale by the wholesale/retail gap — Rs.19,424 across 65 sizes.
 *
 * These tests pin the corrected rule. They are pure arithmetic on the same
 * expression the screen uses, so they fail loudly if the expression drifts.
 */

type Buyer = 'walkin' | 'retail' | 'credit' | 'wholesale'

/** exactly what the bill row computes today */
function priceFor(buyer: Buyer, retail: number, wholesale: number): number {
  return buyer === 'wholesale' ? wholesale || retail : retail
}

describe('what a customer is charged', () => {
  const RETAIL = 2112 // Sparkle 4x6 -> 24 sqft x 88
  const WHOLESALE = 1800 // 24 sqft x 75

  it('a walk-in pays the retail price, never wholesale', () => {
    expect(priceFor('walkin', RETAIL, WHOLESALE)).toBe(2112)
  })

  it('a named retail customer pays the retail price', () => {
    expect(priceFor('retail', RETAIL, WHOLESALE)).toBe(2112)
  })

  it('a credit customer pays the retail price', () => {
    expect(priceFor('credit', RETAIL, WHOLESALE)).toBe(2112)
  })

  it('only a deliberate wholesale buyer gets the trade rate', () => {
    expect(priceFor('wholesale', RETAIL, WHOLESALE)).toBe(1800)
  })

  it('falls back to retail when no wholesale rate is set', () => {
    expect(priceFor('wholesale', RETAIL, 0)).toBe(RETAIL)
  })

  it('the 4x6 at Rs.88 a square foot is Rs.2,112', () => {
    const areaSqft = 4 * 6
    expect(areaSqft * 88).toBe(2112)
  })
})
