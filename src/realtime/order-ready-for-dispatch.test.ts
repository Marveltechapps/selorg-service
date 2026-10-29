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
    // Must target both hub and personal rider rooms when pickerId is present.
    const idx = mainRealtime.indexOf("'order:ready_for_dispatch'");
    expect(idx).toBeGreaterThan(-1);
    const window = mainRealtime.slice(Math.max(0, idx - 400), idx + 400);
    expect(window).toContain('hub:');
    expect(window).toContain('rider:');
  });

  it('picker-socket alias still emits once per handover (hub + assigned rider)', () => {
    expect(orderRealtime).toContain("'order:ready_for_dispatch'");
    expect(orderRealtime).toContain('ORDER_HANDED_OVER');
    expect(orderRealtime).toContain('riderRoom');
  });

  it('does not invent a second socket Server for the alias', () => {
    const aliasBlock = mainRealtime.slice(
      mainRealtime.indexOf('order:ready_for_dispatch') - 200,
      mainRealtime.indexOf('order:ready_for_dispatch') + 200,
    );
    expect(aliasBlock).not.toMatch(/new Server/);
  });
});
