import { hsdBusinessDayStart, isCustomerOrderOffHsdLive, isHsdBusinessDayTicket } from './hhd.shift-assign';

describe('HSD business-day eligibility', () => {
  const prev = process.env.HSD_ORDER_CARRYOVER_MINUTES;
  afterEach(() => {
    if (prev === undefined) delete process.env.HSD_ORDER_CARRYOVER_MINUTES;
    else process.env.HSD_ORDER_CARRYOVER_MINUTES = prev;
  });

  it('starts at IST midnight minus the default 2h carry-over', () => {
    delete process.env.HSD_ORDER_CARRYOVER_MINUTES;
    // 10:00 IST on 7 Oct 2026 = 04:30Z
    const start = hsdBusinessDayStart(new Date('2026-10-07T04:30:00Z'));
    // IST midnight 7 Oct = 18:30Z 6 Oct; minus 2h = 16:30Z
    expect(start.toISOString()).toBe('2026-10-06T16:30:00.000Z');
  });

  it('uses the IST date even when UTC is still the previous day', () => {
    process.env.HSD_ORDER_CARRYOVER_MINUTES = '0';
    // 01:00 IST on 7 Oct = 19:30Z on 6 Oct
    expect(hsdBusinessDayStart(new Date('2026-10-06T19:30:00Z')).toISOString()).toBe('2026-10-06T18:30:00.000Z');
  });

  it('accepts late-night carry-over tickets and rejects older ones', () => {
    process.env.HSD_ORDER_CARRYOVER_MINUTES = '120';
    const now = new Date('2026-10-07T04:30:00Z');
    expect(isHsdBusinessDayTicket({ createdAt: new Date('2026-10-06T17:00:00Z') }, now)).toBe(true); // 22:30 IST yesterday
    expect(isHsdBusinessDayTicket({ createdAt: new Date('2026-10-06T10:00:00Z') }, now)).toBe(false); // 15:30 IST yesterday
    expect(isHsdBusinessDayTicket({ createdAt: null }, now)).toBe(true);
  });

  it('treats a dashboard-completed order as off the HSD live list', () => {
    expect(isCustomerOrderOffHsdLive('delivered')).toBe(true);
    expect(isCustomerOrderOffHsdLive('on-the-way')).toBe(true);
    expect(isCustomerOrderOffHsdLive('arrived')).toBe(true);
    expect(isCustomerOrderOffHsdLive('cancelled')).toBe(true);
    expect(isCustomerOrderOffHsdLive('getting-packed')).toBe(false);
    expect(isCustomerOrderOffHsdLive('confirmed')).toBe(false);
  });
});
