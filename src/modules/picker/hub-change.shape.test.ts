import { noticeIsDenoted, summarizeHubChange } from './hub-change.shape';

describe('hub change notice', () => {
  const now = Date.parse('2026-12-14T09:00:00Z');

  it('stays marked until the worker confirms the move', () => {
    expect(noticeIsDenoted({
      toHubKey: 'hsr',
      changedAt: new Date(now - 10 * 86400000),
      acknowledgedAt: null,
    }, now)).toBe(true);
  });

  it('stays marked for 7 days after they confirm it', () => {
    expect(noticeIsDenoted({
      toHubKey: 'hsr',
      changedAt: new Date(now - 2 * 86400000),
      acknowledgedAt: new Date(now),
    }, now)).toBe(true);
    expect(noticeIsDenoted({
      toHubKey: 'hsr',
      changedAt: new Date(now - 8 * 86400000),
      acknowledgedAt: new Date(now),
    }, now)).toBe(false);
  });

  it('shows a pending request and the latest hub move', () => {
    const view = summarizeHubChange({
      hubChangeRequest: {
        status: 'pending',
        toHubKey: 'hsr',
        fromHubKey: 'kor',
        reason: 'Closer to home',
        requestedAt: new Date(now),
      },
      hubChangeNotice: {
        toHubKey: 'kor',
        fromHubKey: 'ind',
        changedAt: new Date(now - 1000),
        source: 'admin',
        acknowledgedAt: null,
      },
    }, new Map([
      ['hsr', 'HSR Layout'],
      ['kor', 'Koramangala'],
      ['ind', 'Indiranagar'],
    ]), now);

    expect(view.pending).toBe(true);
    expect(view.request?.toHubName).toBe('HSR Layout');
    expect(view.request?.fromHubName).toBe('Koramangala');
    expect(view.notice?.denoted).toBe(true);
    expect(view.notice?.fromHubName).toBe('Indiranagar');
    expect(view.notice?.toHubName).toBe('Koramangala');
  });
});
