import type {
  Customer,
  CustomerPriceRule,
  ProductVariant,
  SaleType,
} from '../types/domain'

export interface PriceSuggestion {
  price: number | null
  source: 'customer_rule' | 'wholesale_default' | 'retail_default' | 'none'
  label: string
  detail?: string
}

/**
 * Section 3.1 / 3.2 — Price selection order:
 * 1. Valid customer-specific rule (agreed price or % discount)
 * 2. Selected sale type default (wholesale for wholesale, retail for retail)
 * 3. Configured default — if that is missing, return none and force manual entry.
 * Wholesale must never silently fall back to retail (Section 3.3).
 */
export function suggestPrice(
  variant: ProductVariant,
  saleType: SaleType,
  customer?: Customer | null,
  rules?: CustomerPriceRule[]
): PriceSuggestion {
  const basis = saleType === 'wholesale' ? variant.wholesale_price : variant.retail_price
  const basisLabel = saleType === 'wholesale' ? 'Wholesale price' : 'Retail price (suggested)'

  if (customer && rules && rules.length > 0) {
    const rule = rules.find(
      (r) => r.is_active && r.customer_id === customer.id && (r.variant_id === variant.id || (!r.variant_id && !r.category_id))
    )
    if (rule) {
      if (rule.agreed_price !== null && rule.agreed_price !== undefined && rule.agreed_price > 0) {
        return {
          price: rule.agreed_price,
          source: 'customer_rule',
          label: 'Customer price',
          detail: `Agreed price for ${customer.name}`,
        }
      }
      if (rule.discount_percent && rule.discount_percent > 0 && basis && basis > 0) {
        const discounted = Math.round(basis * (1 - rule.discount_percent / 100) * 100) / 100
        return {
          price: discounted,
          source: 'customer_rule',
          label: 'Customer discount',
          detail: `${rule.discount_percent}% off ${basisLabel.toLowerCase()}`,
        }
      }
    }
  }

  if (basis !== null && basis !== undefined && basis > 0) {
    return {
      price: basis,
      source: saleType === 'wholesale' ? 'wholesale_default' : 'retail_default',
      label: saleType === 'wholesale' ? 'Wholesale price' : 'Suggested retail',
      detail: saleType === 'wholesale' ? 'Default wholesale price' : 'Suggested only — adjust freely on this bill',
    }
  }

  return {
    price: null,
    source: 'none',
    label: 'Enter actual price',
    detail:
      saleType === 'wholesale'
        ? 'No wholesale price set. Enter the agreed wholesale price for this bill.'
        : 'No retail price set. Enter the price agreed for this bill.',
  }
}

export interface LimitCheckLine {
  actual_unit_price: number
  suggested_price: number | null
  qty: number
  line_discount: number
}

export interface EmployeeLimitCheck {
  withinLimits: boolean
  violations: string[]
}

/**
 * Section 7 — employee safeguard check.
 * - A price below the allowed floor (relative to suggested price) requires approval.
 * - A bill discount above the allowed percentage requires approval.
 * Owner has no limits.
 */
export function checkEmployeeLimits(
  lines: LimitCheckLine[],
  limits: { max_discount_percent: number; max_price_floor_percent: number }
): EmployeeLimitCheck {
  const violations: string[] = []
  for (const line of lines) {
    if (line.suggested_price && line.suggested_price > 0) {
      const floor = line.suggested_price * (1 - limits.max_price_floor_percent / 100)
      if (line.actual_unit_price + 0.005 < floor) {
        violations.push(
          `Price ₹${line.actual_unit_price.toFixed(2)} is below the allowed floor of ₹${floor.toFixed(2)} ` +
            `(${limits.max_price_floor_percent}% below suggested).`
        )
      }
    }
  }
  const gross = lines.reduce((s, l) => s + l.actual_unit_price * l.qty, 0)
  const discounts = lines.reduce((s, l) => s + l.line_discount, 0)
  if (gross > 0) {
    const discountPercent = (discounts / gross) * 100
    if (discountPercent > limits.max_discount_percent + 0.0001) {
      violations.push(
        `Bill discount ${discountPercent.toFixed(1)}% exceeds the allowed ${limits.max_discount_percent}%.`
      )
    }
  }
  return { withinLimits: violations.length === 0, violations }
}
