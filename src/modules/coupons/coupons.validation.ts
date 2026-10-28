import { z } from 'zod';

export const validateCouponSchema = z.object({
  coupon_code: z.string().min(1),
  user_id: z.string().optional(),
  cart_items: z.array(z.record(z.string(), z.any())).optional(),
  cart_value: z.union([z.number(), z.string()]).optional(),
  payment_method: z.string().optional(),
  zone: z.string().optional(),
  delivery_fee: z.union([z.number(), z.string()]).optional(),
});
export type ValidateCouponInput = z.infer<typeof validateCouponSchema>;

export const redeemCouponSchema = z.object({
  coupon_code: z.string().min(1),
  user_id: z.string().optional(),
  order_id: z.string().min(1),
  cart_items: z.array(z.record(z.string(), z.any())).optional(),
  cart_value: z.union([z.number(), z.string()]).optional(),
  payment_method: z.string().optional(),
  zone: z.string().optional(),
  delivery_fee: z.union([z.number(), z.string()]).optional(),
});
export type RedeemCouponInput = z.infer<typeof redeemCouponSchema>;

export const createCouponSchema = z.object({
  code: z.string().trim().min(1, 'code is required'),
  name: z.string().trim().optional(),
  description: z.string().trim().optional(),
  discountType: z.string().optional(),
  discountValue: z.number(),
  minOrderAmount: z.number().optional(),
  maxDiscountAmount: z.number().nullable().optional(),
  validFrom: z.union([z.string(), z.date()]).optional(),
  validTo: z.union([z.string(), z.date()]).optional(),
  isActive: z.boolean().optional(),
  usageLimit: z.number().nullable().optional(),
  showInSections: z.array(z.string()).optional(),
});
export type CreateCouponInput = z.infer<typeof createCouponSchema>;

const updateCouponFields = {
  code: z.string().trim().min(1).optional(),
  name: z.string().optional(),
  description: z.string().optional(),
  discountType: z.string().optional(),
  discountValue: z.number().optional(),
  minOrderAmount: z.number().optional(),
  minOrderValue: z.number().optional(),
  maxDiscountAmount: z.number().nullable().optional(),
  maxDiscount: z.number().nullable().optional(),
  validFrom: z.union([z.string(), z.date(), z.null()]).optional(),
  validTo: z.union([z.string(), z.date(), z.null()]).optional(),
  startDate: z.union([z.string(), z.date(), z.null()]).optional(),
  endDate: z.union([z.string(), z.date(), z.null()]).optional(),
  isActive: z.boolean().optional(),
  status: z.enum(['active', 'paused', 'expired']).optional(),
  usageLimit: z.number().nullable().optional(),
  usagePerUser: z.number().optional(),
  showInSections: z.array(z.string()).optional(),
  discountOn: z.string().optional(),
  applicableCategories: z.array(z.string()).optional(),
  applicableProducts: z.array(z.string()).optional(),
  applicableSkuIds: z.array(z.string()).optional(),
  priorityRank: z.number().optional(),
  bannerImageUrl: z.string().optional(),
  themeColor: z.string().optional(),
  deepLink: z.string().optional(),
  termsAndConditions: z.string().optional(),
  isFirstOrderOnly: z.boolean().optional(),
  isStackable: z.boolean().optional(),
  paymentRestriction: z.string().optional(),
  targetSegment: z.string().optional(),
  targetZones: z.array(z.string()).optional(),
};

/** Allow-list. `usageCount` is server-owned and cannot be written by the dashboard. */
export const updateCouponSchema = z.object(updateCouponFields);
export type UpdateCouponInput = z.infer<typeof updateCouponSchema>;
