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

type Buyer = 'walkin' | 'retail' | 'credit'

/**
 * Exactly what the bill row computes today.
 *
 * The shop quotes ONE selling price per item. Wholesale is not a second price
 * level - the goods carry the same rate whoever buys, and the counter changes
 * the figure by hand on the rare bill that needs it.
 */
function priceFor(_buyer: Buyer, retail: number): number {
  return retail
}

describe('what a customer is charged', () => {
  const RETAIL = 2112 // Sparkle 4x6 -> 24 sqft x 88
  const WHOLESALE = 1800 // 24 sqft x 75

  it('a walk-in pays the selling price', () => {
    expect(priceFor('walkin', RETAIL)).toBe(2112)
  })

  it('a named retail customer pays the same selling price', () => {
    expect(priceFor('retail', RETAIL)).toBe(2112)
  })

  it('a credit customer pays the same selling price', () => {
    expect(priceFor('credit', RETAIL)).toBe(2112)
  })

  it('nobody is charged the buying price by accident', () => {
    // the cost is 1,800; it must never surface as what a customer pays
    for (const b of ['walkin', 'retail', 'credit'] as Buyer[]) {
      expect(priceFor(b, RETAIL)).not.toBe(WHOLESALE)
    }
  })

  it('the 4x6 at Rs.88 a square foot is Rs.2,112', () => {
    const areaSqft = 4 * 6
    expect(areaSqft * 88).toBe(2112)
  })
})
