import type { StaffMember } from '../types/domain'
import type { SraCarpetsDatabase } from '../db/dexie'
import { db } from '../db/dexie'
import { BusinessRuleError } from '../lib/errors'
import { createProduct, type ProductInput } from './catalog'

/**
 * Bulk entry.
 *
 * Typing a carpet range one dialog at a time is the slowest part of running a
 * shop with hundreds of lines. These helpers exist so a whole delivery can be
 * entered as one list: every row is attempted, and the ones that fail are
 * reported by row number instead of aborting the batch.
 */

export interface BulkProductRow extends ProductInput {
  /** shown to the operator when this row fails */
  rowLabel: string
}

export interface BulkResult<T> {
  created: T[]
  failed: Array<{ row: string; message: string }>
}

export async function createProductsBulk(
  rows: BulkProductRow[],
  actor: StaffMember,
  targetDb: SraCarpetsDatabase = db
): Promise<BulkResult<{ id: string; name: string; sku: string }>> {
  const created: Array<{ id: string; name: string; sku: string }> = []
  const failed: Array<{ row: string; message: string }> = []

  for (const row of rows) {
    try {
      const result = await createProduct(row, actor, targetDb)
      created.push({ id: result.product.id, name: result.product.name, sku: result.product.sku })
    } catch (err) {
      failed.push({
        row: row.rowLabel,
        message: err instanceof BusinessRuleError ? err.message : err instanceof Error ? err.message : 'Could not save this product.',
      })
    }
  }

  return { created, failed }
}

/**
 * Parse a pasted block of products.
 *
 * Expects one product per line, pipe or tab separated:
 *   Name | Category | Size | Retail | Wholesale
 * Anything after the fifth column is treated as a note and ignored, so a
 * spreadsheet copied straight out of Excel works without re-formatting.
 */
export interface ParsedProductLine {
  name: string
  category: string
  size: string
  retail: number | null
  wholesale: number | null
  /** ₹ per square foot when the sheet quotes a rate, else null */
  rateSqft: number | null
  /** what the shop actually paid per unit, when the sheet says so */
  cost: number | null
  /** how many are on the shelf right now */
  qty: number | null
  error?: string
}

export function parseProductPaste(text: string): ParsedProductLine[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    // a line of nothing but separators or punctuation carries no product
    .filter((line) => /[\p{L}\p{N}]/u.test(line))
    .filter((line) => !/^(name|carpet|product|item)\s*[|\t]/i.test(line)) // tolerate a header row
    .map((line) => {
      const cells = line.split(/\s*[|\t]\s*/)
      // name | category | size | retail | wholesale | cost | qty — later columns
      // are optional, so a four-column sheet still reads exactly as before.
      // A column written "88/sqft" is read as a rate, not as a piece price.
      const looksLikeRate = (v: string) => /\/\s*(sq\s*ft|sqft|sf)/i.test(v)
      const [name = '', category = '', size = '', col4 = '', wholesale = '', cost = '', qty = ''] = cells
      const parseMoney = (v: string): number | null => {
        const cleaned = v.replace(/[₹,\s]/g, '')
        if (!cleaned) return null
        const n = Number(cleaned)
        return Number.isFinite(n) ? n : null
      }
      // "88/sqft" in the retail column is a rate; a bare number stays a price
      const retailIsRate = looksLikeRate(col4)
      const row: ParsedProductLine = {
        name: name.trim(),
        category: category.trim(),
        size: size.trim(),
        retail: retailIsRate ? null : parseMoney(col4),
        wholesale: parseMoney(wholesale),
        rateSqft: retailIsRate ? parseMoney(col4.replace(/\/.*$/, '')) : null,
        cost: parseMoney(cost),
        qty: parseMoney(qty),
      }
      if (!row.name) row.error = 'Name is empty'
      return row
    })
}
