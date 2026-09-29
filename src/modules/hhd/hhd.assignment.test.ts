import { resolveShiftWindow, isWithin } from './hhd.availability.service';
import { deriveAssignmentStep, ASSIGNMENT_STEP } from './hhd.models';
import { ORDER_STATUS } from './hhd.constants';

/** Instant for a wall-clock time in the hub timezone (IST, UTC+5:30). */
const ist = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);

describe('resolveShiftWindow', () => {
  const day = ist(2026, 9, 28);

  it('resolves a dated day slot on the booking day in hub time', () => {
    const w = resolveShiftWindow({ startTime: '06:00', endTime: '14:00' }, day, ist(2026, 9, 28, 10));
    expect(w?.startAt).toEqual(ist(2026, 9, 28, 6));
    expect(w?.endAt).toEqual(ist(2026, 9, 28, 14));
  });

  it('ends overnight slots on the following hub day', () => {
    const w = resolveShiftWindow({ startTime: '22:00', endTime: '06:00' }, day, ist(2026, 9, 29, 2));
    expect(w?.startAt).toEqual(ist(2026, 9, 28, 22));
    expect(w?.endAt).toEqual(ist(2026, 9, 29, 6));
    expect(isWithin(w, ist(2026, 9, 29, 2))).toBe(true);
  });

  it('picks yesterday\'s occurrence of an undated overnight slot while it is still running', () => {
    const now = ist(2026, 9, 29, 3);
    const w = resolveShiftWindow({ startTime: '22:00', endTime: '06:00', date: null }, null, now);
    expect(w?.startAt).toEqual(ist(2026, 9, 28, 22));
    expect(isWithin(w, now)).toBe(true);
  });

  it('uses today for an undated day slot', () => {
    const now = ist(2026, 9, 28, 9);
    const w = resolveShiftWindow({ startTime: '08:00', endTime: '12:00' }, null, now);
    expect(w?.startAt).toEqual(ist(2026, 9, 28, 8));
    expect(isWithin(w, now)).toBe(true);
  });

  it('rejects malformed times', () => {
    expect(resolveShiftWindow({ startTime: 'morning', endTime: '12:00' }, day)).toBeNull();
    expect(isWithin(null)).toBe(false);
  });
});

describe('isWithin', () => {
  const w = { startAt: ist(2026, 9, 28, 6), endAt: ist(2026, 9, 28, 14) };

  it('includes the start and excludes the end', () => {
    expect(isWithin(w, ist(2026, 9, 28, 6))).toBe(true);
    expect(isWithin(w, ist(2026, 9, 28, 13, 59))).toBe(true);
    expect(isWithin(w, ist(2026, 9, 28, 14))).toBe(false);
    expect(isWithin(w, ist(2026, 9, 28, 5, 59))).toBe(false);
  });
});

describe('deriveAssignmentStep', () => {
  const owner = 'picker-1';

  it('has no step while the order sits in the pool', () => {
    expect(deriveAssignmentStep({ userId: null, status: ORDER_STATUS.PENDING })).toBeNull();
  });

  it.each([
    [ORDER_STATUS.PENDING, ASSIGNMENT_STEP.ASSIGNED],
    [ORDER_STATUS.RECEIVED, ASSIGNMENT_STEP.BAG_SCAN],
    [ORDER_STATUS.BAG_SCANNED, ASSIGNMENT_STEP.PRODUCT_SCAN],
    [ORDER_STATUS.PICKING, ASSIGNMENT_STEP.PRODUCT_SCAN],
    [ORDER_STATUS.PHOTO_VERIFIED, ASSIGNMENT_STEP.RACK_SCAN],
    [ORDER_STATUS.RACK_ASSIGNED, ASSIGNMENT_STEP.RACK_SCAN],
    [ORDER_STATUS.HANDED_OFF, ASSIGNMENT_STEP.COMPLETED],
  ])('maps %s to %s', (status, step) => {
    expect(deriveAssignmentStep({ userId: owner, status })).toBe(step);
  });

  it('moves to the photo step once picking is confirmed', () => {
    expect(deriveAssignmentStep({ userId: owner, status: ORDER_STATUS.PICKING, pickCompletedAt: new Date() })).toBe(
      ASSIGNMENT_STEP.PHOTO,
    );
  });

  it('only treats completed as done once racked', () => {
    expect(deriveAssignmentStep({ userId: owner, status: ORDER_STATUS.COMPLETED, rackLocation: 'Rack-A1-Slot2' })).toBe(
      ASSIGNMENT_STEP.COMPLETED,
    );
    expect(deriveAssignmentStep({ userId: owner, status: ORDER_STATUS.COMPLETED })).toBe(ASSIGNMENT_STEP.PHOTO);
  });
});
