export type ErrorCode =
  | 'VALIDATION'
  | 'INSUFFICIENT_STOCK'
  | 'PRICE_LIMIT'
  | 'CREDIT_NOT_ALLOWED'
  | 'PERMISSION'
  | 'IMMUTABLE'
  | 'NEGATIVE_STOCK'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'CONVERSION'
  | 'UNBALANCED'

/** User-facing business rule violation. Messages are plain language by design. */
export class BusinessRuleError extends Error {
  constructor(
    message: string,
    public code: ErrorCode = 'VALIDATION',
    public details?: Record<string, unknown>
  ) {
    super(message)
    this.name = 'BusinessRuleError'
  }
}

export const ErrorCodes = {
  VALIDATION: 'VALIDATION',
  INSUFFICIENT_STOCK: 'INSUFFICIENT_STOCK',
  PRICE_LIMIT: 'PRICE_LIMIT',
  CREDIT_NOT_ALLOWED: 'CREDIT_NOT_ALLOWED',
  PERMISSION: 'PERMISSION',
  IMMUTABLE: 'IMMUTABLE',
  NEGATIVE_STOCK: 'NEGATIVE_STOCK',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  CONVERSION: 'CONVERSION',
  UNBALANCED: 'UNBALANCED',
} as const
