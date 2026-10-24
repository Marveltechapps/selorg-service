import { PickerUser } from './picker.models';
import { logger } from '../../utils/logger';

const missingRole = { $or: [{ workforceRole: null }, { workforceRole: { $exists: false } }] };

/**
 * Existing accounts were created before workforceRole was stored. A vehicle or
 * completed trips mark a rider. A handheld link with neither marks a picker.
 * After this, delivery routes no longer trust the client header.
 */
export async function backfillWorkforceRoles(): Promise<void> {
  const pickers = await PickerUser.updateMany(
    {
      $and: [
        missingRole,
        { hhdUserId: { $ne: null } },
        { $or: [{ vehicleType: null }, { vehicleType: '' }, { vehicleType: { $exists: false } }] },
        { $or: [{ totalTrips: null }, { totalTrips: { $lte: 0 } }, { totalTrips: { $exists: false } }] },
      ],
    },
    { $set: { workforceRole: 'picker' } },
  );
  const riders = await PickerUser.updateMany(
    {
      $and: [
        missingRole,
        {
          $or: [
            { vehicleType: { $exists: true, $nin: [null, ''] } },
            { totalTrips: { $gt: 0 } },
          ],
        },
      ],
    },
    { $set: { workforceRole: 'rider' } },
  );
  if (pickers.modifiedCount || riders.modifiedCount) {
    logger.info('[workforce] Backfilled account roles', {
      pickers: pickers.modifiedCount,
      riders: riders.modifiedCount,
    });
  }
}
