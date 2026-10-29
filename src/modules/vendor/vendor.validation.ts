import { z } from 'zod';

export const VENDOR_CATEGORIES = [
  'Fruits & Vegetables',
  'Dairy & Eggs',
  'Bakery',
  'Staples & Grains',
  'Snacks & Beverages',
  'Meat & Seafood',
  'Frozen',
  'Personal Care',
  'Household',
  'Packaging',
  'Other',
] as const;

export const VENDOR_PAYMENT_TERMS = ['advance', 'net7', 'net15', 'net30', 'net45', 'net60'] as const;
export const VENDOR_STATUSES = ['pending', 'active', 'on_hold', 'offboarded'] as const;

const GSTIN = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const PAN = /^[A-Z]{5}\d{4}[A-Z]$/;
const MOBILE = /^(\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}$/;

/** Defaults-free optional uppercased string — safe for partial updates under Zod 4. */
const optionalUpper = (re: RegExp, message: string) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .refine((v) => v === '' || re.test(v), message)
    .optional();

const taxInfoFields = z.object({
  gstin: optionalUpper(GSTIN, 'Enter a valid 15-character GSTIN'),
  pan: optionalUpper(PAN, 'Enter a valid PAN, e.g. ABCDE1234F'),
});

/**
 * Field definitions without `.default()`. Zod 4 applies defaults even through
 * `.optional()` / `.partial()`, so update schemas must use this base.
 */
const vendorFields = z.object({
  vendorName: z.string().trim().min(2, 'Vendor name must be at least 2 characters').max(100),
  category: z.enum(VENDOR_CATEGORIES, { error: 'Choose a category' }),
  contact: z.object({
    name: z.string().trim().min(2, 'Contact name is required').max(80),
    phone: z.string().trim().regex(MOBILE, 'Enter a valid 10-digit Indian mobile number'),
    email: z.string().trim().toLowerCase().email('Enter a valid email').max(120),
  }),
  address: z.object({
    line1: z.string().trim().min(3, 'Address is required').max(200),
    city: z.string().trim().min(2, 'City is required').max(60),
    state: z.string().trim().min(2, 'State is required').max(60),
    pincode: z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode'),
  }),
  taxInfo: taxInfoFields,
  paymentTerms: z.enum(VENDOR_PAYMENT_TERMS),
  leadTimeDays: z.coerce.number().int().min(0).max(60),
});

const gstinMatchesPan = (v: { taxInfo?: { gstin?: string; pan?: string } }) =>
  !v.taxInfo?.gstin || !v.taxInfo?.pan || v.taxInfo.gstin.slice(2, 12) === v.taxInfo.pan;

export const createVendorSchema = vendorFields
  .extend({
    taxInfo: taxInfoFields
      .extend({
        gstin: optionalUpper(GSTIN, 'Enter a valid 15-character GSTIN').default(''),
        pan: optionalUpper(PAN, 'Enter a valid PAN, e.g. ABCDE1234F').default(''),
      })
      .default({ gstin: '', pan: '' }),
    paymentTerms: z.enum(VENDOR_PAYMENT_TERMS).default('net15'),
    leadTimeDays: z.coerce.number().int().min(0).max(60).default(2),
  })
  .refine(gstinMatchesPan, {
    message: 'PAN must match characters 3–12 of the GSTIN',
    path: ['taxInfo', 'pan'],
  });
export type CreateVendorInput = z.infer<typeof createVendorSchema>;

export const updateVendorSchema = vendorFields
  .partial()
  .strip()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update')
  .refine(gstinMatchesPan, { message: 'PAN must match characters 3–12 of the GSTIN', path: ['taxInfo', 'pan'] });
export type UpdateVendorInput = z.infer<typeof updateVendorSchema>;

export const vendorIdParamsSchema = z.object({
  vendorId: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid vendor id'),
});

export const vendorStatusSchema = z.object({
  status: z.enum(['on_hold', 'offboarded']),
  reason: z.string().trim().min(3, 'Give a reason (at least 3 characters)').max(300),
});
export type VendorStatusInput = z.infer<typeof vendorStatusSchema>;
