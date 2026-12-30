import { z } from 'zod';
import { isStaffEmailAllowed, staffEmailError } from '../../config/staff-email';

export const adminLoginSchema = z.object({
  email: z.string().trim().email('Valid email address required'),
  password: z.string().min(1, 'Password is required'),
  role: z.string().trim().optional(),
});
export type AdminLoginInput = z.infer<typeof adminLoginSchema>;

export const updateProfileSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(2, 'Name must be at least 2 characters')
      .max(80, 'Name must be at most 80 characters')
      .regex(/^[A-Za-z][A-Za-z .'-]*$/, 'Name can contain letters, spaces, dots, apostrophes and hyphens only'),
    phone: z
      .string()
      .trim()
      .regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number')
      .or(z.literal(''))
      .optional(),
  })
  .strict();
export type UpdateProfileInput = z.infer<typeof updateProfileSchema>;

export const changePasswordSchema = z
  .object({
    currentPassword: z.string().min(1, 'Current password is required').max(128),
    newPassword: z
      .string()
      .min(8, 'New password must be at least 8 characters')
      .max(72, 'New password must be at most 72 characters')
      .regex(/[A-Za-z]/, 'New password must contain a letter')
      .regex(/\d/, 'New password must contain a number'),
  })
  .strict()
  .refine((v) => v.newPassword !== v.currentPassword, {
    message: 'New password must be different from the current password',
    path: ['newPassword'],
  });
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;

export const searchQuerySchema = z
  .object({
    q: z.string().trim().min(2, 'Type at least 2 characters').max(60, 'Search is limited to 60 characters'),
    limit: z.coerce.number().int().min(1).max(10).default(5),
  })
  .strict();
export type SearchQuery = z.infer<typeof searchQuerySchema>;

/** 14 modules × 8 actions, matching the dashboard Roles & Permissions grid. */
const accessMatrixSchema = z.array(z.string().regex(/^[01]{8}$/)).length(14);

export const createRoleSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  roleType: z.enum(['system', 'custom']).optional(),
  permissions: z.array(z.string()).min(1),
  accessScope: z.enum(['global', 'zone', 'store']).optional(),
  accessMatrix: accessMatrixSchema.optional(),
});
export type CreateRoleInput = z.infer<typeof createRoleSchema>;

export const updateRoleSchema = z.object({
  name: z.string().trim().optional(),
  description: z.string().trim().optional(),
  roleType: z.enum(['system', 'custom']).optional(),
  permissions: z.array(z.string()).optional(),
  accessScope: z.enum(['global', 'zone', 'store']).optional(),
  isActive: z.boolean().optional(),
  accessMatrix: accessMatrixSchema.optional(),
});
export type UpdateRoleInput = z.infer<typeof updateRoleSchema>;

export const createRoleFromTemplateSchema = z.object({
  name: z.string().trim().min(1),
  templateId: z.string().trim().optional(),
  templateKey: z.string().trim().optional(),
  description: z.string().trim().optional(),
  accessScope: z.enum(['global', 'zone', 'store']).optional(),
});
export type CreateRoleFromTemplateInput = z.infer<typeof createRoleFromTemplateSchema>;

export const updateRoleMatrixSchema = z.object({
  permissions: z.array(z.string()),
  accessScope: z.enum(['global', 'zone', 'store']).optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).optional(),
});
export type UpdateRoleMatrixInput = z.infer<typeof updateRoleMatrixSchema>;

export const importRoleConfigSchema = z.object({
  role: z.object({
    name: z.string().trim().min(1),
    description: z.string().trim().optional(),
    accessScope: z.enum(['global', 'zone', 'store']).optional(),
    riskLevel: z.enum(['low', 'medium', 'high']).optional(),
    permissions: z.array(z.string()).min(1),
  }),
  overwrite: z.boolean().optional(),
});
export type ImportRoleConfigInput = z.infer<typeof importRoleConfigSchema>;

export const createPermissionSchema = z.object({
  name: z.string().trim().min(1),
  displayName: z.string().trim().min(1),
  module: z.string().trim().min(1),
  description: z.string().trim().optional(),
  category: z.enum(['read', 'write', 'delete', 'admin']).optional(),
  action: z.string().trim().optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).optional(),
  dependsOn: z.array(z.string()).optional(),
});
export type CreatePermissionInput = z.infer<typeof createPermissionSchema>;

export const updatePermissionSchema = z.object({
  displayName: z.string().trim().optional(),
  module: z.string().trim().optional(),
  description: z.string().trim().optional(),
  category: z.enum(['read', 'write', 'delete', 'admin']).optional(),
  action: z.string().trim().optional(),
  riskLevel: z.enum(['low', 'medium', 'high']).optional(),
  dependsOn: z.array(z.string()).optional(),
  isActive: z.boolean().optional(),
});
export type UpdatePermissionInput = z.infer<typeof updatePermissionSchema>;

export const createUserSchema = z.object({
  email: z.string().trim().email().refine((v) => isStaffEmailAllowed(v), staffEmailError),
  password: z.string().min(8, 'Password must be at least 8 characters'),
  name: z.string().trim().min(1),
  department: z.string().trim().optional(),
  roleId: z.string().trim().optional(),
  reportingManagerId: z.string().trim().optional(),
  location: z.array(z.string()).optional(),
  twoFactorEnabled: z.boolean().optional(),
  startDate: z.string().optional(),
  notes: z.string().optional(),
  assignedStores: z.array(z.string()).optional(),
  primaryStoreId: z.string().optional(),
  stallId: z.string().trim().optional(),
  emailVerifiedToken: z.string().optional(),
  /** Operations Admin / Rider Manager: confine to the assigned locations. */
  restrictToAssignment: z.boolean().optional(),
});
export type CreateUserInput = z.infer<typeof createUserSchema>;

export const updateUserSchema = z.object({
  name: z.string().trim().optional(),
  department: z.string().trim().optional(),
  roleId: z.string().trim().optional(),
  status: z.enum(['active', 'inactive', 'suspended']).optional(),
  reportingManagerId: z.string().trim().optional(),
  location: z.array(z.string()).optional(),
  notes: z.string().optional(),
  assignedStores: z.array(z.string()).optional(),
  primaryStoreId: z.string().optional(),
  restrictToAssignment: z.boolean().optional(),
});
export type UpdateUserInput = z.infer<typeof updateUserSchema>;

export const assignRoleSchema = z.object({
  roleId: z.string().trim().min(1, 'roleId is required'),
});
export type AssignRoleInput = z.infer<typeof assignRoleSchema>;

export const resetPasswordSchema = z.object({
  sendEmail: z.boolean().optional(),
});
export type ResetPasswordInput = z.infer<typeof resetPasswordSchema>;

export const bulkUserActionSchema = z.object({
  action: z.enum(['activate', 'deactivate', 'assign_role', 'update', 'reset_password']),
  userIds: z.array(z.string()).min(1, 'userIds (non-empty array) is required'),
  roleId: z.string().optional(),
  updates: z
    .object({
      status: z.enum(['active', 'inactive', 'suspended']).optional(),
      department: z.string().optional(),
      notes: z.string().optional(),
    })
    .optional(),
  sendEmail: z.boolean().optional(),
});
export type BulkUserActionInput = z.infer<typeof bulkUserActionSchema>;

export const sendCreateUserOtpSchema = z.object({
  email: z.string().trim().email('Email is required').refine((v) => isStaffEmailAllowed(v), staffEmailError),
  name: z.string().trim().min(1).optional(),
});
export type SendCreateUserOtpInput = z.infer<typeof sendCreateUserOtpSchema>;

export const verifyCreateUserOtpSchema = z.object({
  email: z.string().trim().email(),
  otp: z.string().trim().regex(/^\d{4}$/, 'Enter the 4-digit code'),
  verificationRequestId: z.string().trim().min(1),
});
export type VerifyCreateUserOtpInput = z.infer<typeof verifyCreateUserOtpSchema>;
