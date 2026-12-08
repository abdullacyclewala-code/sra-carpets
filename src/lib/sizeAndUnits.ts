import Decimal from 'decimal.js'
import type { DimensionUnit, ProductShape, StockUnit } from '../types/domain'

Decimal.set({ precision: 24, rounding: Decimal.ROUND_HALF_UP })

export function money(val: number | string | Decimal | null | undefined): number {
  if (val === null || val === undefined || val === '') return 0
  return new Decimal(val).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

export function qty4(val: number | string | Decimal | null | undefined): number {
  if (val === null || val === undefined || val === '') return 0
  return new Decimal(val).toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toNumber()
}

export function addMoney(...vals: Array<number | null | undefined>): number {
  let sum = new Decimal(0)
  for (const v of vals) {
    sum = sum.plus(v ?? 0)
  }
  return sum.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

export function subMoney(a: number, b: number): number {
  return new Decimal(a).minus(b).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

export function mulMoney(a: number, b: number): number {
  return new Decimal(a).times(b).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber()
}

export function formatINR(amount: number | null | undefined): string {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return '—'
  const rounded = money(amount)
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: rounded % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(rounded)
}

export function formatNum(n: number | null | undefined, maxDecimals = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '—'
  return new Intl.NumberFormat('en-IN', {
    minimumFractionDigits: 0,
    maximumFractionDigits: maxDecimals,
  }).format(n)
}

export interface ParsedSizeResult {
  valid: boolean
  error?: string
  widthFt?: number
  lengthFt?: number
  diameterFt?: number
  areaSqft?: number
  display?: string
}

const FEET_PER_METRE = new Decimal('3.280839895')
const FEET_PER_INCH = new Decimal(1).dividedBy(12)

export function toFeet(value: number, unit: DimensionUnit = 'ft'): Decimal {
  const d = new Decimal(value)
  if (unit === 'ft') return d
  if (unit === 'metre') return d.times(FEET_PER_METRE)
  return d.times(FEET_PER_INCH)
}

export function feetToMetres(ft: number): number {
  return new Decimal(ft).dividedBy(FEET_PER_METRE).toDecimalPlaces(4).toNumber()
}

export function metresToFeet(m: number): number {
  return new Decimal(m).times(FEET_PER_METRE).toDecimalPlaces(4).toNumber()
}

function cleanNumDisplay(d: Decimal): string {
  return d.toDecimalPlaces(2).toNumber().toString()
}

/**
 * Section 2 — Strict Size Parser (Feet by default)
 * Accepts: "4*6", "4x6", "4 x 6", "4×6", "4.5x6.5", "2.5*10"
 * Rejects: "4*", "0x6", "-4x6", "abc", "4x6x8" — never guesses!
 */
export function parseSizeExpression(
  rawInput: string,
  shape: ProductShape = 'rectangle',
  inputUnit: DimensionUnit = 'ft',
  manualAreaSqft?: number | null
): ParsedSizeResult {
  const trimmed = rawInput.trim()

  if (!trimmed) {
    if (shape === 'custom' && manualAreaSqft !== undefined && manualAreaSqft !== null) {
      if (manualAreaSqft <= 0 || Number.isNaN(manualAreaSqft)) {
        return { valid: false, error: 'Custom shape area must be greater than zero.' }
      }
      const area = new Decimal(manualAreaSqft).toDecimalPlaces(4).toNumber()
      return {
        valid: true,
        areaSqft: area,
        display: `${cleanNumDisplay(new Decimal(area))} sq ft (custom)`,
      }
    }
    return { valid: true } // Blank size is allowed when saving a product (Section 2 & 3.3)
  }

  if (shape === 'round') {
    const roundClean = trimmed.replace(/\s*(ft|feet|round|dia|diameter)\s*/gi, '').trim()
    if (!/^\d+(\.\d+)?$/.test(roundClean)) {
      return {
        valid: false,
        error: 'Enter round carpet diameter as a positive number (for example, 5 for 5 ft round).',
      }
    }
    const rawDia = Number(roundClean)
    if (rawDia <= 0) {
      return { valid: false, error: 'Diameter must be greater than zero.' }
    }
    const diaFt = toFeet(rawDia, inputUnit)
    const radius = diaFt.dividedBy(2)
    const area = new Decimal(Math.PI).times(radius).times(radius).toDecimalPlaces(4)
    return {
      valid: true,
      diameterFt: diaFt.toDecimalPlaces(3).toNumber(),
      areaSqft: area.toNumber(),
      display: `${cleanNumDisplay(diaFt)} ft round`,
    }
  }

  if (shape === 'custom') {
    if (!manualAreaSqft || manualAreaSqft <= 0) {
      return { valid: false, error: 'Enter a valid positive area in sq ft for a custom shape.' }
    }
    return {
      valid: true,
      areaSqft: new Decimal(manualAreaSqft).toDecimalPlaces(4).toNumber(),
      display: `${trimmed} (${cleanNumDisplay(new Decimal(manualAreaSqft))} sq ft)`,
    }
  }

  // Standard W x L parsing: strip optional trailing "ft" / "feet"
  // "4 × 6 ft" is how the app prints a size, so it must also be able to read it
  // back. A stray trailing unit or spacing must never reject or rewrite a size.
  //
  // Inches are the shop's own words too: a doormat is "22/16" meaning 22 in x
  // 16 in. If the size says inches, believe it — reading it as feet turns a
  // doormat into a 22 ft carpet and quietly corrupts the area and the tax.
  const saysInches = /(in|inch|inches|")\s*$/i.test(trimmed)
  if (saysInches) inputUnit = 'inch'
  const withoutUnitSuffix = trimmed.replace(/\s*(ft|feet|m|mtr|in|inch|inches|")\s*$/i, '').trim()
  const normalised = withoutUnitSuffix.replace(/\s*([*xX×/])\s*/g, '$1')

  // Width × length. '/' is included because it is how sizes are written by
  // hand and read off a supplier's list — "3/5" means 3 ft by 5 ft here, never
  // a fraction, which is how the trade writes it.
  const match = normalised.match(/^([+-]?\d*(?:\.\d+)?)([*xX×/])([+-]?\d*(?:\.\d+)?)$/)
  if (!match) {
    return {
      valid: false,
      error: `Invalid size "${trimmed}". Enter width × length like 4×6, 4x6, 3/5 or 2.5×10.`,
    }
  }

  const leftStr = match[1]
  const rightStr = match[3]
  if (!leftStr || !rightStr || !/^\d+(\.\d+)?$/.test(leftStr) || !/^\d+(\.\d+)?$/.test(rightStr)) {
    return {
      valid: false,
      error: `Incomplete size "${trimmed}". Both width and length must be positive numbers (e.g. 4×6).`,
    }
  }

  const rawW = Number(leftStr)
  const rawL = Number(rightStr)
  if (rawW <= 0 || rawL <= 0) {
    return {
      valid: false,
      error: `Invalid size "${trimmed}". Width and length must both be greater than zero.`,
    }
  }

  const wFt = toFeet(rawW, inputUnit)
  const lFt = toFeet(rawL, inputUnit)
  const areaSqft = wFt.times(lFt).toDecimalPlaces(4)

  const unitLabel = inputUnit === 'inch' ? 'in' : 'ft'
  const display =
    inputUnit === 'inch'
      ? `${cleanNumDisplay(new Decimal(rawW))} × ${cleanNumDisplay(new Decimal(rawL))} in`
      : `${cleanNumDisplay(wFt)} × ${cleanNumDisplay(lFt)} ${unitLabel}`

  return {
    valid: true,
    widthFt: wFt.toDecimalPlaces(3).toNumber(),
    lengthFt: lFt.toDecimalPlaces(3).toNumber(),
    areaSqft: areaSqft.toNumber(),
    display,
  }
}

/**
 * Section 2 & 3.5 — Verified Unit & Roll Conversions
 * Converts a quantity in `saleUnit` into the variant's `baseUnit` AND if a roll
 * is selected, calculates the exact roll length in feet consumed.
 * Blocks immediately if dimensions/width are missing when required.
 */
export interface UnitConversionOutcome {
  ok: boolean
  error?: string
  baseQty?: number
  rollLengthConsumedFt?: number
  areaSqft?: number
}

export function computeBaseQuantityAndRollCut(params: {
  qty: number
  fromUnit: StockUnit
  baseUnit: StockUnit
  areaSqft?: number | null
  widthFt?: number | null
  rollWidthFt?: number | null
}): UnitConversionOutcome {
  const { qty, fromUnit, baseUnit, areaSqft, widthFt, rollWidthFt } = params
  if (qty <= 0 || Number.isNaN(qty)) {
    return { ok: false, error: 'Quantity must be greater than zero.' }
  }

  const dQty = new Decimal(qty)
  const effectiveWidthFt = rollWidthFt ?? widthFt ?? null

  // Case 1: Same unit and no roll cut needed
  if (fromUnit === baseUnit && !rollWidthFt) {
    return {
      ok: true,
      baseQty: dQty.toDecimalPlaces(4).toNumber(),
      areaSqft:
        fromUnit === 'sqft'
          ? dQty.toDecimalPlaces(4).toNumber()
          : fromUnit === 'piece' && areaSqft
            ? dQty.times(areaSqft).toDecimalPlaces(4).toNumber()
            : undefined,
    }
  }

  // Helper to compute area in sqft from fromUnit
  let computedAreaSqft: Decimal | null = null
  if (fromUnit === 'sqft') {
    computedAreaSqft = dQty
  } else if (fromUnit === 'piece') {
    if (!areaSqft || areaSqft <= 0) {
      return {
        ok: false,
        error: 'Verified product dimensions are required to convert between pieces and area/length.',
      }
    }
    computedAreaSqft = dQty.times(areaSqft)
  } else if (fromUnit === 'metre') {
    // 1 linear metre of carpet/runner of width W ft => length in ft = qty * 3.280839895
    if (baseUnit === 'sqft' || rollWidthFt) {
      if (!effectiveWidthFt || effectiveWidthFt <= 0) {
        return {
          ok: false,
          error: 'Verified roll or carpet width is required to convert linear metres to square feet.',
        }
      }
      const lenFt = dQty.times(FEET_PER_METRE)
      computedAreaSqft = lenFt.times(effectiveWidthFt)
    }
  }

  // Roll length consumption calculation (Section 2: length consumed = area sold / roll width, in same unit!)
  let rollLengthConsumedFt: number | undefined
  if (rollWidthFt) {
    if (rollWidthFt <= 0) {
      return { ok: false, error: 'Roll width must be verified and greater than zero.' }
    }
    const rWidth = new Decimal(rollWidthFt)
    if (fromUnit === 'metre') {
      rollLengthConsumedFt = dQty.times(FEET_PER_METRE).toDecimalPlaces(3).toNumber()
      computedAreaSqft = new Decimal(rollLengthConsumedFt).times(rWidth)
    } else if (fromUnit === 'sqft') {
      rollLengthConsumedFt = dQty.dividedBy(rWidth).toDecimalPlaces(3).toNumber()
      computedAreaSqft = dQty
    } else if (fromUnit === 'piece') {
      if (!areaSqft || areaSqft <= 0) {
        return { ok: false, error: 'Piece dimensions are required to cut from a roll.' }
      }
      const totalArea = dQty.times(areaSqft)
      rollLengthConsumedFt = totalArea.dividedBy(rWidth).toDecimalPlaces(3).toNumber()
      computedAreaSqft = totalArea
    }
  }

  // Convert into variant's canonical baseUnit
  let baseQtyDec: Decimal
  if (fromUnit === baseUnit) {
    baseQtyDec = dQty
  } else if (baseUnit === 'sqft') {
    if (!computedAreaSqft) {
      return { ok: false, error: 'Verified dimensions are required to calculate square feet.' }
    }
    baseQtyDec = computedAreaSqft
  } else if (baseUnit === 'metre') {
    if (fromUnit === 'sqft') {
      if (!effectiveWidthFt || effectiveWidthFt <= 0) {
        return {
          ok: false,
          error: 'Verified width is required to convert square feet to linear metres.',
        }
      }
      const lengthFt = dQty.dividedBy(effectiveWidthFt)
      baseQtyDec = lengthFt.dividedBy(FEET_PER_METRE)
    } else if (fromUnit === 'piece') {
      if (!areaSqft || !effectiveWidthFt || effectiveWidthFt <= 0) {
        return {
          ok: false,
          error: 'Verified dimensions and width are required to convert pieces to metres.',
        }
      }
      const lengthFt = dQty.times(areaSqft).dividedBy(effectiveWidthFt)
      baseQtyDec = lengthFt.dividedBy(FEET_PER_METRE)
    } else {
      baseQtyDec = dQty
    }
  } else {
    // baseUnit === 'piece'
    if (!areaSqft || areaSqft <= 0 || !computedAreaSqft) {
      return {
        ok: false,
        error: 'Verified piece dimensions are required to convert area/length into pieces.',
      }
    }
    baseQtyDec = computedAreaSqft.dividedBy(areaSqft)
  }

  return {
    ok: true,
    baseQty: baseQtyDec.toDecimalPlaces(4).toNumber(),
    rollLengthConsumedFt,
    areaSqft: computedAreaSqft ? computedAreaSqft.toDecimalPlaces(4).toNumber() : undefined,
  }
}

/**
 * Pricing a carpet by area.
 *
 * A shop quotes "₹88 a square foot" and the size is 3 × 5 ft. The customer
 * pays 88 × 15 = ₹1,320, not ₹88. The same carpet quoted per piece has a
 * whole price. Both must be correct, and the two must agree, so the app stores
 * the area rate and derives the piece price from the same dimensions.
 */
export interface AreaPricingResult {
  areaSqft: number | null
  /** the whole price for one piece: rate × area */
  piecePrice: number | null
  /** the price of one square foot, derived back from the piece price */
  ratePerSqft: number | null
}

export function priceFromRatePerSqft(ratePerSqft: number, areaSqft: number | null): AreaPricingResult {
  if (areaSqft === null || !(areaSqft > 0)) {
    return { areaSqft: areaSqft ?? null, piecePrice: null, ratePerSqft: ratePerSqft > 0 ? ratePerSqft : null }
  }
  const piecePrice = new Decimal(ratePerSqft).times(areaSqft).toDecimalPlaces(2).toNumber()
  return {
    areaSqft,
    piecePrice,
    ratePerSqft: ratePerSqft > 0 ? ratePerSqft : null,
  }
}

export function priceFromPiecePrice(piecePrice: number, areaSqft: number | null): AreaPricingResult {
  if (areaSqft === null || !(areaSqft > 0)) {
    return { areaSqft: areaSqft ?? null, piecePrice: piecePrice > 0 ? piecePrice : null, ratePerSqft: null }
  }
  return {
    areaSqft,
    piecePrice,
    ratePerSqft: new Decimal(piecePrice).dividedBy(areaSqft).toDecimalPlaces(2).toNumber(),
  }
}

/** "₹88/sqft · 3 × 5 ft = 15 sqft = ₹1,320" — the line the owner can read on screen. */
export function describeAreaPricing(
  ratePerSqft: number | null,
  areaSqft: number | null,
  sizeLabel?: string | null
): string | null {
  if (!ratePerSqft || ratePerSqft <= 0) return null
  if (areaSqft === null || !(areaSqft > 0)) {
    return `₹${formatNum(ratePerSqft)} per sq ft`
  }
  const total = new Decimal(ratePerSqft).times(areaSqft).toDecimalPlaces(2).toNumber()
  return `${sizeLabel ? `${sizeLabel} = ` : ''}${formatNum(areaSqft)} sq ft × ₹${formatNum(ratePerSqft)} = ₹${formatNum(total)}`
}
