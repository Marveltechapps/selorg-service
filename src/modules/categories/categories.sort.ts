import { getBrandId } from '../../config/brand';

/**
 * Display order for category lists. Sodakku categories imported before the master sheet
 * order was saved all have order 0; they were created top to bottom from the sheet, so
 * `_id` keeps them in sheet order.
 */
export function categoryDisplaySort(): Record<string, 1> {
  return getBrandId() === 'sodakku' ? { order: 1, _id: 1 } : { order: 1 };
}
