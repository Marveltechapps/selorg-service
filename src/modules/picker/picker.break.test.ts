import { breakOverrunSecondsOf, breakStatusOf, breaksOnHubDay, splitBreaks } from './picker.break.service';

const at = (min: number) => new Date(Date.UTC(2026, 9, 2, 6, min, 0));

describe('picker breaks', () => {
  it('reports the full allowance when no break was taken', () => {
    expect(breakStatusOf({ breaks: [], breakAllowanceMinutes: 30 }, at(0))).toEqual({
      onBreak: false,
      allowanceSeconds: 1800,
      totalSeconds: 0,
      usedSeconds: 0,
      remainingSeconds: 1800,
      overrunSeconds: 0,
      currentBreakStartedAt: null,
      breaksTaken: 0,
    });
  });

  it('counts closed breaks plus the running one within the allowance', () => {
    const status = breakStatusOf({
      breakAllowanceMinutes: 30,
      breaks: [{ startTime: at(0), endTime: at(10) }, { startTime: at(20) }],
    }, at(25));
    expect(status.onBreak).toBe(true);
    expect(status.usedSeconds).toBe(15 * 60);
    expect(status.remainingSeconds).toBe(15 * 60);
    expect(status.overrunSeconds).toBe(0);
    expect(status.currentBreakStartedAt).toBe(at(20).toISOString());
  });

  it('keeps a running break open past the limit and reports the extra as overrun', () => {
    const status = breakStatusOf({ breakAllowanceMinutes: 30, breaks: [{ startTime: at(0) }] }, at(40));
    expect(status.onBreak).toBe(true);
    expect(status.totalSeconds).toBe(40 * 60);
    expect(status.usedSeconds).toBe(30 * 60);
    expect(status.remainingSeconds).toBe(0);
    expect(status.overrunSeconds).toBe(10 * 60);
  });

  it('attributes overrun to the break that crossed the allowance', () => {
    const splits = splitBreaks({
      breakAllowanceMinutes: 30,
      breaks: [{ startTime: at(0), endTime: at(20) }, { startTime: at(60), endTime: at(75) }],
    });
    expect(splits.map((b) => b.overrunSeconds)).toEqual([0, 5 * 60]);
  });

  it('caps open breaks at checkout time', () => {
    const rec = { breakAllowanceMinutes: 10, punchOut: at(30), breaks: [{ startTime: at(5) }] };
    expect(breakOverrunSecondsOf(rec, at(90))).toBe(15 * 60);
  });

  it('treats a missing session as no break', () => {
    expect(breakStatusOf(null).onBreak).toBe(false);
  });

  it('counts only the current hub day, so yesterday does not use up today', () => {
    const now = new Date('2026-10-24T10:00:00+05:30');
    const yesterday = new Date('2026-10-23T09:00:00+05:30');
    const today = new Date('2026-10-24T04:00:00+05:30');
    const counted = breaksOnHubDay([
      { startTime: yesterday, endTime: new Date(yesterday.getTime() + 40 * 60 * 1000) },
      { startTime: today, endTime: new Date(today.getTime() + 10 * 60 * 1000) },
    ], now);
    const status = breakStatusOf({ breaks: counted, breakAllowanceMinutes: 30 }, now);
    expect(status.usedSeconds).toBe(10 * 60);
    expect(status.remainingSeconds).toBe(20 * 60);
    expect(status.breaksTaken).toBe(1);
  });

  it('counts an overnight break only from today\'s midnight', () => {
    const now = new Date('2026-10-24T01:00:00+05:30');
    const started = new Date('2026-10-23T22:00:00+05:30');
    const counted = breaksOnHubDay([{ startTime: started }], now);
    const status = breakStatusOf({ breaks: counted, breakAllowanceMinutes: 30 }, now);
    expect(status.onBreak).toBe(true);
    expect(status.usedSeconds).toBe(30 * 60);
    expect(status.overrunSeconds).toBe(30 * 60);
  });
});
