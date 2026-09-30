import {
  parseTemplateHours, parseTemplateDays, parseTemplateBreakMinutes, parseTemplateCapacity, scopeCoversHub,
} from './picker.shift-template.service';
import { slotWindow, startOpensAt } from './picker.shift.service';

/** Instant for a wall-clock time in the hub timezone (IST, UTC+5:30). */
const ist = (y: number, m: number, d: number, h = 0, mi = 0) =>
  new Date(Date.UTC(y, m - 1, d, h, mi) - 330 * 60000);

describe('parseTemplateHours', () => {
  it('reads 24h ranges with any dash', () => {
    expect(parseTemplateHours('06:00 – 14:00')).toEqual({ startTime: '06:00', endTime: '14:00' });
    expect(parseTemplateHours('22:00-06:00')).toEqual({ startTime: '22:00', endTime: '06:00' });
  });

  it('converts 12h times', () => {
    expect(parseTemplateHours('6:00 PM – 4:00 AM')).toEqual({ startTime: '18:00', endTime: '04:00' });
    expect(parseTemplateHours('12:00 AM to 11:59 PM')).toEqual({ startTime: '00:00', endTime: '23:59' });
  });

  it('rejects text without two times', () => {
    expect(parseTemplateHours('morning')).toBeNull();
    expect(parseTemplateHours('08:00')).toBeNull();
  });
});

describe('parseTemplateDays', () => {
  it('expands ranges, including wrap-around', () => {
    expect([...(parseTemplateDays('Mon–Sun') as Set<number>)].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...(parseTemplateDays('Sat–Sun') as Set<number>)].sort()).toEqual([0, 6]);
    expect([...(parseTemplateDays('Fri - Mon') as Set<number>)].sort()).toEqual([0, 1, 5, 6]);
  });

  it('reads lists and keywords', () => {
    expect([...(parseTemplateDays('Mon, Wed, Fri') as Set<number>)].sort()).toEqual([1, 3, 5]);
    expect(parseTemplateDays('Daily')?.size).toBe(7);
    expect([...(parseTemplateDays('Weekdays') as Set<number>)].sort()).toEqual([1, 2, 3, 4, 5]);
    expect(parseTemplateDays('whenever')).toBeNull();
  });
});

describe('break and capacity', () => {
  it('parses break durations', () => {
    expect(parseTemplateBreakMinutes('30 min')).toBe(30);
    expect(parseTemplateBreakMinutes('1 hour')).toBe(60);
    expect(parseTemplateBreakMinutes('1h 30m')).toBe(90);
    expect(parseTemplateBreakMinutes('45')).toBe(45);
    expect(parseTemplateBreakMinutes('')).toBe(0);
  });

  it('parses headcount targets', () => {
    expect(parseTemplateCapacity('8 per store')).toBe(8);
    expect(parseTemplateCapacity('none')).toBeNull();
  });
});

describe('scopeCoversHub', () => {
  const adyar = { warehouseKey: 'chennai-adyar', name: 'Adyar Darkstore', address: 'Lattice Bridge Road, Adyar, Chennai', code: 'DS-01' };

  it('matches global scopes', () => {
    expect(scopeCoversHub('All dark stores', adyar)).toBe(true);
    expect(scopeCoversHub('', adyar)).toBe(true);
  });

  it('matches by code, key, name or city', () => {
    expect(scopeCoversHub('DS-01, DS-02', adyar)).toBe(true);
    expect(scopeCoversHub('chennai-adyar', adyar)).toBe(true);
    expect(scopeCoversHub('Adyar', adyar)).toBe(true);
    expect(scopeCoversHub('Chennai', adyar)).toBe(true);
  });

  it('does not match unrelated stores', () => {
    expect(scopeCoversHub('DS-02 Koramangala', adyar)).toBe(false);
    expect(scopeCoversHub('Velachery, Guindy', adyar)).toBe(false);
    expect(scopeCoversHub('Bengaluru', adyar)).toBe(false);
  });
});

describe('slotWindow', () => {
  it('ends an overnight 18:00 → 04:00 slot on the next hub day', () => {
    const w = slotWindow({ startTime: '18:00', endTime: '04:00', date: ist(2026, 9, 29) }, null);
    expect(w?.startAt).toEqual(ist(2026, 9, 29, 18));
    expect(w?.endAt).toEqual(ist(2026, 9, 30, 4));
  });

  it('treats equal start and end as a 24-hour slot', () => {
    const w = slotWindow({ startTime: '08:00', endTime: '08:00', date: ist(2026, 9, 29) }, null);
    expect(w && (w.endAt.getTime() - w.startAt.getTime()) / 3600000).toBe(24);
  });

  it('opens Start My Shift exactly at the scheduled start by default', () => {
    const w = slotWindow({ startTime: '08:00', endTime: '18:00', date: ist(2026, 9, 29) }, null);
    expect(startOpensAt(w!)).toEqual(ist(2026, 9, 29, 8));
  });
});
