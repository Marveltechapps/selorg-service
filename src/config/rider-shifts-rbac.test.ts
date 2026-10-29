/**
 * RID-06: legacy `/rider/shifts/*` self-service paths require shifts/roster/riders
 * modules — no RBAC skip that lets any authenticated dashboard user through.
 */
import { actionFor, matchPolicy } from './rbac-routes';

describe('RID-06 legacy rider shift RBAC', () => {
  it.each([
    '/rider/shifts/available',
    '/rider/shifts/available/list',
    '/rider/shifts/my',
    '/rider/shifts/select',
    '/rider/shifts/cancel',
    '/rider/shifts/start',
    '/rider/shifts/end',
  ])('%s is not skipped and requires shifts/roster/riders', (path) => {
    const hit = matchPolicy(path);
    expect(hit).not.toBeNull();
    expect(hit!.policy.skip).toBeFalsy();
    expect(hit!.policy.modules).toEqual(
      expect.arrayContaining(['shifts', 'roster', 'riders']),
    );
  });

  it('POST /rider/shifts/select requires a write action (not open to any admin via skip)', () => {
    const hit = matchPolicy('/rider/shifts/select');
    expect(hit).not.toBeNull();
    expect(hit!.policy.skip).toBeFalsy();
    expect(actionFor('POST', '/rider/shifts/select', hit!.policy)).toBe('create');
  });

  it('keeps health/legal/support-chat skipped for non-dashboard auth', () => {
    expect(matchPolicy('/rider/health')?.policy.skip).toBe(true);
    expect(matchPolicy('/rider/legal/terms')?.policy.skip).toBe(true);
    expect(matchPolicy('/rider/support-chat/conversation')?.policy.skip).toBe(true);
  });
});
