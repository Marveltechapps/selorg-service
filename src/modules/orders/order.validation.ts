import { z } from 'zod';
import { MAX_DELIVERY_TIP_INR } from '../rider-earnings/tip.rules';

export const listOrdersQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    status: z.string().trim().optional(),
  })
  .passthrough();
export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

export const createOrderSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().trim().min(1),
        variantId: z.string().trim().optional(),
        quantity: z.number().int().min(1).optional(),
      }),
    )
    .min(1, 'Items required'),
  addressId: z.string().trim().min(1, 'Address not found'),
  paymentMethodId: z.string().trim().optional(),
  paymentMethodType: z.enum(['card', 'upi', 'cash', 'wallet', 'digital']).optional(),
  couponCode: z.string().trim().optional(),
  deliveryTip: z.number().finite().min(0).max(MAX_DELIVERY_TIP_INR).optional(),
  deliveryNotes: z.string().trim().optional(),
  customerName: z.string().trim().optional(),
  customerEmail: z.string().trim().optional(),
  customerPhone: z.string().trim().optional(),
  /** `now` = express; `today:slot-1` / `tomorrow:slot-2` = scheduled. */
  deliverySlotOptionId: z.string().trim().optional(),
  deliveryMode: z.enum(['express', 'scheduled']).optional(),
});
export type CreateOrderInput = z.infer<typeof createOrderSchema>;

const bankAccountSchema = z.object({
  accountHolder: z.string().trim().min(2).max(80),
  accountNumber: z.string().trim().regex(/^\d{9,18}$/, 'Enter a valid account number'),
  ifsc: z.string().trim().regex(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, 'Enter a valid IFSC'),
  bankName: z.string().trim().min(2).max(80),
});

/** Accept missing/empty body (clients may POST with no JSON). */
export const cancelOrderSchema = z.preprocess(
  (val) => (val == null || typeof val !== 'object' ? {} : val),
  z
    .object({
      reason: z.string().trim().optional(),
      refundMethod: z.enum(['wallet', 'bank_transfer', 'original_payment']).optional(),
      bankAccount: bankAccountSchema.optional(),
    })
    .superRefine((val, ctx) => {
      if (val.refundMethod === 'bank_transfer' && !val.bankAccount) {
        ctx.addIssue({ code: 'custom', message: 'Bank account details are required', path: ['bankAccount'] });
      }
    }),
);
export type CancelOrderInput = z.infer<typeof cancelOrderSchema>;

export const rateOrderSchema = z.object({
  rating: z.number().int().min(1).max(5),
  comment: z.string().trim().optional(),
});
export type RateOrderInput = z.infer<typeof rateOrderSchema>;

export const verifyOrderOtpSchema = z.object({
  otp: z.string().trim().min(1, 'OTP required'),
});
export type VerifyOrderOtpInput = z.infer<typeof verifyOrderOtpSchema>;

export const updateOrderStatusSchema = z.object({
  status: z.enum(['confirmed', 'getting-packed', 'on-the-way', 'arrived', 'delivered', 'cancelled']),
  actor: z.string().trim().optional(),
  note: z.string().trim().optional(),
  riderId: z.string().trim().optional(),
});
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
