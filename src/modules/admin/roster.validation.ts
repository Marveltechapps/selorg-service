import { z } from 'zod';

const objectId = (label: string) => z.string({ required_error: `${label} is required` }).regex(/^[a-f0-9]{24}$/i, `Invalid ${label.toLowerCase()}`);

export const rosterListQuerySchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Date must be YYYY-MM-DD').optional(),
});

export const availablePickersQuerySchema = z.object({ shiftId: objectId('Shift id') });

export const rosterAssignSchema = z.object({ shiftId: objectId('Shift id'), pickerId: objectId('Picker id') }).strict();

export const rosterSwapSchema = z
  .object({ pickerId: objectId('Picker id'), fromShiftId: objectId('Current shift id'), toShiftId: objectId('New shift id') })
  .strict()
  .refine((v) => v.fromShiftId !== v.toShiftId, { message: 'Pick a different shift to move to', path: ['toShiftId'] });

export const rosterRemoveSchema = z
  .object({
    shiftId: objectId('Shift id'),
    pickerId: objectId('Picker id'),
    reason: z.string().trim().max(200, 'Reason can be at most 200 characters').optional(),
  })
  .strict();

export const rosterRemindSchema = z.object({ shiftId: objectId('Shift id') }).strict();
