import { z } from 'zod'

export const customerSchema = z.object({
  name: z.string().trim().min(1, 'Customer name is required.'),
  phone: z
    .string()
    .trim()
    .regex(/^[0-9+\-\s()]{0,20}$/, 'Phone number contains invalid characters.')
    .optional()
    .or(z.literal('')),
  address: z.string().optional(),
  city: z.string().optional(),
  customer_type: z.enum(['retail', 'wholesale', 'both']).default('retail'),
  gstin: z.string().optional(),
  notes: z.string().optional(),
})

export const supplierSchema = z.object({
  name: z.string().trim().min(1, 'Supplier name is required.'),
  phone: z.string().optional(),
  email: z.union([z.literal(''), z.string().email('Enter a valid email or leave it blank.')]).optional(),
  address: z.string().optional(),
  gstin: z.string().optional(),
  notes: z.string().optional(),
})

export const staffSchema = z.object({
  full_name: z.string().trim().min(1, 'Employee name is required.'),
  role: z.enum(['owner', 'employee']),
  pin_code: z
    .string()
    .trim()
    .regex(/^\d{4}$/, 'PIN must be exactly 4 digits.'),
  phone: z.string().optional(),
})

export const variantSchema = z.object({
  design: z.string().optional(),
  colour: z.string().optional(),
  size_input: z.string().optional(),
  base_unit: z.enum(['piece', 'metre', 'sqft']),
  default_sale_unit: z.enum(['piece', 'metre', 'sqft']),
  wholesale_price: z.number().nonnegative().nullable().optional(),
  retail_price: z.number().nonnegative().nullable().optional(),
  net_rate_reference: z.number().nonnegative().nullable().optional(),
})

export const productSchema = z.object({
  name: z.string().trim().min(1, 'Product name is required.'),
  category_id: z.string().min(1, 'Category is required.'),
  brand: z.string().optional(),
  material: z.string().optional(),
  description: z.string().optional(),
  track_rolls: z.boolean().default(false),
  tax_rate_percent: z.number().min(0).max(28).default(0),
  variants: z.array(variantSchema).min(1, 'Add at least one size/variant.'),
})

export const expenseSchema = z.object({
  category_id: z.string().min(1, 'Choose an expense category.'),
  amount: z.number().positive('Amount must be greater than zero.'),
  account_id: z.string().min(1, 'Choose the account the money left from.'),
  location_id: z.string().min(1, 'Choose a location.'),
  payee: z.string().optional(),
  notes: z.string().optional(),
  expense_date: z.string().min(1, 'Expense date is required.'),
})

export const paymentSchema = z.object({
  amount: z.number().positive('Payment amount must be greater than zero.'),
  account_id: z.string().min(1, 'Choose a payment account.'),
  payment_method: z.enum(['cash', 'upi', 'bank_transfer']),
  transaction_ref: z.string().optional(),
})

export const salePaymentLineSchema = z.object({
  method: z.enum(['cash', 'upi', 'bank_transfer']),
  amount: z.number().nonnegative(),
  upi_app: z.string().optional(),
  transaction_ref: z.string().optional(),
  account_id: z.string().optional(),
})

export const locationSchema = z
  .object({
    name: z.string().trim().min(1, 'Counter name is required.'),
    code: z.string().trim().min(1, 'Short code is required.').max(12, 'Keep the code 12 characters or fewer.'),
    location_type: z.enum(['main_shop', 'counter', 'warehouse']),
    stock_mode: z.enum(['independent', 'shared_pool']),
    stock_pool_id: z.string().optional().nullable(),
    address: z.string().optional(),
    phone: z.string().optional(),
  })
  .refine((v) => v.stock_mode !== 'shared_pool' || !!v.stock_pool_id, {
    message: 'Choose the shared stock pool this counter draws from.',
    path: ['stock_pool_id'],
  })

export const settingsSchema = z.object({
  business_name: z.string().trim().min(1, 'Business name is required.'),
  invoice_prefix: z
    .string()
    .trim()
    .min(2, 'Invoice prefix must be at least 2 characters.')
    .max(8, 'Invoice prefix must be 8 characters or fewer.')
    .regex(/^[A-Za-z0-9-]+$/, 'Invoice prefix may contain letters, numbers and hyphens only.'),
  phone: z.string().optional(),
  address: z.string().optional(),
  gstin: z.string().optional(),
  gst_enabled: z.boolean(),
  default_tax_percent: z.number().min(0).max(28),
  invoice_footer_note: z.string().optional(),
})

export type ZodIssueMessage = { path: string; message: string }

export function zodMessages(error: z.ZodError): ZodIssueMessage[] {
  return error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }))
}
