import { z } from 'zod';

export const updatePickerProfileSchema = z
  .object({
    name: z.string().optional(),
    email: z.string().optional(),
    phone: z.string().optional(),
    age: z.coerce.number().optional(),
    gender: z.string().optional(),
    photoUri: z.string().optional(),
    locationType: z.string().optional(),
    upiId: z.string().optional(),
    upiName: z.string().optional(),
    gpsLocation: z.record(z.unknown()).optional(),
    dateOfBirth: z.union([z.string(), z.coerce.date()]).optional(),
    dob: z.string().optional(),
    altPhone: z.string().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    pincode: z.string().optional(),
    emgName: z.string().optional(),
    emgPhone: z.string().optional(),
    emgRel: z.string().optional(),
    emergencyContact: z
      .object({
        name: z.string().optional(),
        phone: z.string().optional(),
        relation: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

export const addBankAccountSchema = z
  .object({
    accountHolderName: z.string().optional(),
    holder: z.string().optional(),
    holderName: z.string().optional(),
    accountNumber: z.string().optional(),
    acc: z.string().optional(),
    ifscCode: z.string().optional(),
    ifsc: z.string().optional(),
    bankName: z.string().optional(),
    bank: z.string().optional(),
    branchName: z.string().optional(),
  })
  .passthrough()
  .superRefine((data, ctx) => {
    const holder = String(data.accountHolderName || data.holder || data.holderName || '').trim();
    const accountNumber = String(data.accountNumber || data.acc || '').replace(/\s/g, '');
    const ifsc = String(data.ifscCode || data.ifsc || '').trim().toUpperCase();
    if (!holder) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Account holder name is required', path: ['accountHolderName'] });
    }
    if (!/^\d{9,18}$/.test(accountNumber)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid account number', path: ['accountNumber'] });
    }
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(ifsc)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Invalid IFSC code', path: ['ifscCode'] });
    }
  });

export const submitOnboardingSchema = z
  .object({
    acceptedTermsVersion: z.string().optional(),
    acceptedPrivacyVersion: z.string().optional(),
  })
  .passthrough();

export const withdrawSchema = z.object({
  amount: z.coerce.number().positive('Valid amount is required'),
  accountId: z.string().optional(),
  idempotencyKey: z.string().optional(),
});

export const verifyManagerOtpSchema = z.object({
  otp: z.string().regex(/^\d{4}$/, 'OTP must be exactly 4 numeric digits'),
});

export const registerPushTokenSchema = z.object({
  token: z.string().min(1, 'Push token is required'),
  platform: z.enum(['ios', 'android', 'web']),
  deviceId: z.string().optional(),
  appVersion: z.string().optional(),
});

export const createSupportTicketSchema = z.object({
  subject: z.string().min(1, 'Subject is required').max(200),
  description: z.string().optional(),
  message: z.string().optional(),
  category: z.string().optional(),
});

export const setUpiSchema = z
  .object({
    upi: z.string().optional(),
    upiId: z.string().optional(),
    upiName: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    const upiId = String(data.upiId || data.upi || '').trim();
    if (!/^[\w.-]{2,256}@[a-zA-Z]{2,64}$/.test(upiId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Enter a valid UPI ID (e.g. name@upi)',
        path: ['upi'],
      });
    }
  });
