import { describe, it, expect } from 'vitest'
import { parseSizeExpression } from '../lib/sizeAndUnits'

/**
 * Sizes come off the supplier's paper in two handwritings. Small mats are
 * written in feet (2/3, 4/6); doormats are written in inches (16/24, 22/16).
 * Reading an inch size as feet turns a doormat into a 24 ft carpet, so the
 * units the shop writes must survive being saved, printed and re-read.
 */
describe('sizes as the shop writes them', () => {
  it('reads a small size as feet', () => {
    const r = parseSizeExpression('2/3')
    expect(r.valid).toBe(true)
    expect(r.areaSqft).toBe(6)
    expect(r.display).toBe('2 × 3 ft')
  })

  it('reads a doormat as inches when told it is inches', () => {
    const r = parseSizeExpression('16/24', 'rectangle', 'inch')
    expect(r.valid).toBe(true)
    expect(r.areaSqft).toBeCloseTo(2.6667, 3)
    // a doormat must never print as 16 ft across
    expect(r.display).toBe('16 × 24 in')
  })

  it('believes a size that spells out "in", even when the screen forgot the unit', () => {
    const r = parseSizeExpression('16x24 in')
    expect(r.display).toBe('16 × 24 in')
    expect(r.areaSqft).toBeCloseTo(2.6667, 3)
  })

  it('reads an inch mark as inches', () => {
    expect(parseSizeExpression('22/16"').display).toBe('22 × 16 in')
  })

  it('still treats an unmarked big size as feet, never half-guessing', () => {
    expect(parseSizeExpression('16/24').display).toBe('16 × 24 ft')
  })

  it('re-reads its own inch output without changing it', () => {
    const once = parseSizeExpression('22/16', 'rectangle', 'inch')
    const twice = parseSizeExpression(once.display as string)
    expect(twice.display).toBe(once.display)
    expect(twice.areaSqft).toBe(once.areaSqft)
  })
})
