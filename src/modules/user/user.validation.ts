import { z } from 'zod';

export const updateProfileSchema = z
  .object({
    name: z.string().optional(),
    email: z.string().optional(),
    avatarUrl: z.string().optional(),
    profileImageUrl: z.string().optional(),
    phoneNumber: z.string().optional(),
    mobileNumber: z.string().optional(),
    phone: z.string().optional(),
    savedCheckoutContact: z
      .object({
        fullName: z.string().optional(),
        email: z.string().optional(),
        phone: z.string().optional(),
      })
      .nullable()
      .optional(),
  })
  .passthrough();
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export const changePasswordSchema = z.object({
  currentPassword: z.string().optional(),
  newPassword: z.string().min(6, 'New password must be at least 6 characters'),
});
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const uploadAvatarSchema = z
  .object({
    image: z.string().optional(),
    avatar: z.string().optional(),
    file: z.string().optional(),
  })
  .refine((data) => Boolean(data.image || data.avatar || data.file), {
    message: 'image (base64) is required',
    path: ['image'],
  });
export type UploadAvatarInput = z.infer<typeof uploadAvatarSchema>;
