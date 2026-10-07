jest.mock('../picker/picker.models', () => ({ PickerUser: {}, PickerTransaction: {} }));
jest.mock('./workforce-payout-run.model', () => ({ WorkforcePayoutRun: { exists: jest.fn() } }));

import mongoose from 'mongoose';
import { buildRunLines, cycleLabel, generatePayoutRun, lastClosedWeekKey, runCodeFor, runTotals, weekBounds } from './payout-runs.service';
import { WorkforcePayoutRun } from './workforce-payout-run.model';

const oid = () => new mongoose.Types.ObjectId();

describe('payout run week math', () => {
  it('bounds a week from Monday 00:00 IST to the next Monday', () => {
    const { start, end } = weekBounds('2026-09-28');
    expect(start.toISOString()).toBe('2026-09-27T18:30:00.000Z');
    expect(end.toISOString()).toBe('2026-10-04T18:30:00.000Z');
  });

  it('labels the ISO week and cycle', () => {
    expect(runCodeFor('2026-09-28')).toBe('RUN-2026-W40');
    expect(runCodeFor('2025-12-29')).toBe('RUN-2026-W01');
    expect(cycleLabel('2026-09-28')).toMatch(/^28 Sept? – 4 Oct 2026$/);
  });

  it('picks the last fully closed week in hub time', () => {
    // Wed 7 Oct 2026 10:00 IST → previous Monday is 28 Sep
    expect(lastClosedWeekKey(new Date('2026-10-07T04:30:00Z'))).toBe('2026-09-28');
    // Sun 4 Oct 23:30 IST is still inside the week of 28 Sep → last closed is 21 Sep
    expect(lastClosedWeekKey(new Date('2026-10-04T18:00:00Z'))).toBe('2026-09-21');
    // Mon 5 Oct 00:10 IST → week of 28 Sep has closed
    expect(lastClosedWeekKey(new Date('2026-10-04T18:40:00Z'))).toBe('2026-09-28');
  });
});

describe('buildRunLines / runTotals', () => {
  const active = { _id: oid(), name: 'Arun K', phone: '9876543210', status: 'ACTIVE', currentLocationId: 'chennai-hub' };
  const suspended = { _id: oid(), name: '', phone: '9000000000', phoneIsPlaceholder: true, status: 'SUSPENDED' };
  const idle = { _id: oid(), name: 'Idle', status: 'ACTIVE' };

  it('nets credits against debits, holds suspended workers and skips workers without activity', () => {
    const lines = buildRunLines(
      [active, suspended, idle],
      [
        { _id: active._id, credits: 1250.5, debits: 50, entries: 12 },
        { _id: suspended._id, credits: 300, debits: 0, entries: 3 },
        { _id: idle._id, credits: 0, debits: 0, entries: 0 },
        { _id: oid(), credits: 999, debits: 0, entries: 1 },
      ],
      'rider',
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ name: 'Arun K', gross: 1250.5, deductions: 50, net: 1200.5, onHold: false, storeKey: 'chennai-hub' });
    expect(lines[1]).toMatchObject({ gross: 300, net: 300, onHold: true, holdReason: 'Account suspended', phone: null });
    expect(lines[1]!.name).toMatch(/^Rider ···/);

    expect(runTotals(lines)).toEqual({ people: 2, heldCount: 1, gross: 1550.5, deductions: 50, net: 1200.5, heldNet: 300 });
  });

  it('never pays a negative net when deductions exceed credits', () => {
    const [line] = buildRunLines([active], [{ _id: active._id, credits: 100, debits: 150, entries: 2 }], 'picker');
    expect(line!.net).toBe(0);
  });
});

describe('generatePayoutRun guards', () => {
  it('refuses a week that has not closed', async () => {
    await expect(generatePayoutRun('2026-10-05', 'rider', {}, new Date('2026-10-07T04:30:00Z')))
      .rejects.toMatchObject({ statusCode: 400, code: 'WEEK_NOT_CLOSED' });
  });

  it('blocks a duplicate run for the same workforce and week', async () => {
    (WorkforcePayoutRun.exists as jest.Mock).mockResolvedValueOnce({ _id: oid() });
    await expect(generatePayoutRun('2026-09-28', 'rider', {}, new Date('2026-10-07T04:30:00Z')))
      .rejects.toMatchObject({ statusCode: 409, code: 'DUPLICATE_RUN' });
  });
});
