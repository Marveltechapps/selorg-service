/**
 * RID-05: order:ready_for_dispatch must be emitted on the main Socket.IO
 * bridge (realtime.service) that the Rider App uses — not only /picker-socket.io.
 */
import fs from 'fs';
import path from 'path';

describe('RID-05 order:ready_for_dispatch', () => {
  const mainRealtime = fs.readFileSync(
    path.join(__dirname, '../services/realtime.service.ts'),
    'utf8',
  );
  const orderRealtime = fs.readFileSync(
    path.join(__dirname, 'orderRealtime.ts'),
    'utf8',
  );

  it('main-server RIDER_EVENTS bridge emits order:ready_for_dispatch on handover', () => {
    expect(mainRealtime).toContain("ORDER_HANDED_OVER");
    expect(mainRealtime).toContain("'order:ready_for_dispatch'");
    const idx = mainRealtime.indexOf("'order:ready_for_dispatch'");
    expect(idx).toBeGreaterThan(-1);
    const window = mainRealtime.slice(Math.max(0, idx - 500), idx + 500);
    expect(window).toContain('hub:');
    expect(window).toContain('rider:');
    // INFO-02: assigned path uses personal room; hub only when unassigned.
    expect(window).toMatch(/if \(payload\.pickerId\)/);
    expect(window).toMatch(/else if \(hubKey\)/);
  });

  it('picker-socket alias emits once per handover (personal XOR hub)', () => {
    expect(orderRealtime).toContain("'order:ready_for_dispatch'");
    expect(orderRealtime).toContain('ORDER_HANDED_OVER');
    expect(orderRealtime).toContain('riderRoom');
    const idx = orderRealtime.indexOf("'order:ready_for_dispatch'");
    const window = orderRealtime.slice(Math.max(0, idx - 450), idx + 350);
    expect(window).toMatch(/if \(payload\.pickerId\)/);
    expect(window).toMatch(/} else \{/);
  });

  it('does not invent a second socket Server for the alias', () => {
    const aliasBlock = mainRealtime.slice(
      mainRealtime.indexOf('order:ready_for_dispatch') - 200,
      mainRealtime.indexOf('order:ready_for_dispatch') + 200,
    );
    expect(aliasBlock).not.toMatch(/new Server/);
  });
});
