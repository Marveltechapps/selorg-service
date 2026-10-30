import { z } from 'zod';

const objectIdString = z
  .string()
  .trim()
  .regex(/^[a-fA-F0-9]{24}$/, 'Invalid ObjectId')
  .optional();

export const createCallLogSchema = z
  .object({
    orderId: objectIdString,
    ticketId: objectIdString,
    customerId: objectIdString,
    fromRole: z.enum(['customer', 'support_agent', 'rider', 'darkstore_staff']),
    toRole: z.enum(['customer', 'support_agent', 'rider', 'darkstore_staff']),
    fromUserId: objectIdString,
    toUserId: objectIdString,
    callerPhone: z.string().optional(),
    calleePhone: z.string().optional(),
    virtualNumber: z.string().optional(),
    isMasked: z.boolean().optional(),
    direction: z.enum(['inbound', 'outbound']),
    status: z.enum(['initiated', 'ringing', 'connected', 'missed', 'failed', 'busy', 'declined']),
    startTime: z.coerce.date(),
    endTime: z.coerce.date().optional(),
    duration: z.number().optional(),
    recordingUrl: z.string().optional(),
    agentNotes: z.string().optional(),
    storeId: objectIdString,
  })
  .strict();
