import { z } from 'zod';

export const WORKER_INFO_ITEMS = ['face_photo', 'aadhar_front', 'aadhar_back', 'pan_front', 'pan_back', 'dl', 'bank_details'] as const;

const note = z.string().trim().max(500, 'Note can be at most 500 characters').optional();
const reason = z.string({ required_error: 'Give a reason (at least 3 characters)' }).trim().min(3, 'Give a reason (at least 3 characters)').max(300, 'Reason can be at most 300 characters');

export const workerIdParamsSchema = z.object({ id: z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid application id') });

export const approveWorkerSchema = z.object({ note });

export const rejectWorkerSchema = z.object({ reason, note });

export const requestWorkerInfoSchema = z.object({
  items: z
    .array(z.enum(WORKER_INFO_ITEMS, { errorMap: () => ({ message: `Items must be one of: ${WORKER_INFO_ITEMS.join(', ')}` }) }), {
      required_error: 'Pick at least one item to re-upload',
    })
    .min(1, 'Pick at least one item to re-upload')
    .refine((items) => new Set(items).size === items.length, 'Each item can only be requested once'),
  message: z.string().trim().max(500, 'Message can be at most 500 characters').optional(),
});
export type RequestWorkerInfoInput = z.infer<typeof requestWorkerInfoSchema>;

const STATUS_ALIASES: Record<string, string> = {
  approve: 'approved',
  active: 'approved',
  reject: 'rejected',
  start_review: 'under_review',
  request_information: 'docs_required',
};

export const riderStatusSchema = z
  .object({
    status: z
      .string()
      .trim()
      .transform((s) => s.toLowerCase().replace(/[\s-]+/g, '_'))
      .transform((s) => STATUS_ALIASES[s] ?? s)
      .pipe(z.enum(['under_review', 'docs_required', 'approved', 'rejected'], { message: 'Invalid status value' })),
    note,
  })
  .refine((v) => v.status !== 'rejected' || (v.note?.length ?? 0) >= 3, {
    message: 'Give a reason for rejecting (at least 3 characters)',
    path: ['note'],
  });
export type RiderStatusInput = z.infer<typeof riderStatusSchema>;
