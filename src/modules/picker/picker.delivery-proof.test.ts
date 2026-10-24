import { dropProximityProblem, pendingReviewForDrop, riderMayTakeHub, DROP_RADIUS_METERS } from './picker.delivery-proof';

const drop = { latitude: 13.0067, longitude: 80.2206 };

describe('delivery proof', () => {
  it('refuses a completion with no rider fix', () => {
    expect(dropProximityProblem(undefined, drop)?.code).toBe('LOCATION_REQUIRED');
  });

  it('refuses a completion when the drop has no pin', () => {
    expect(dropProximityProblem({ latitude: 13.0067, longitude: 80.2206 }, null)?.code).toBe('DROP_LOCATION_UNKNOWN');
  });

  it('accepts a rider standing on the drop pin', () => {
    expect(dropProximityProblem(drop, drop)).toBeNull();
  });

  it('refuses a rider farther than the drop radius', () => {
    const far = { latitude: drop.latitude + 0.01, longitude: drop.longitude };
    const problem = dropProximityProblem(far, drop);
    expect(problem?.code).toBe('TOO_FAR_FROM_DROP');
    expect(DROP_RADIUS_METERS).toBe(200);
  });

  it('flags a missing pin or a distant fix for review instead of blocking the rider', () => {
    expect(pendingReviewForDrop(dropProximityProblem({ latitude: 13.0067, longitude: 80.2206 }, null)).pendingReview).toBe(true);
    const far = dropProximityProblem({ latitude: drop.latitude + 0.01, longitude: drop.longitude }, drop);
    expect(pendingReviewForDrop(far).pendingReview).toBe(true);
    expect(pendingReviewForDrop(dropProximityProblem(undefined, drop)).pendingReview).toBe(false);
    expect(pendingReviewForDrop(null).pendingReview).toBe(false);
  });
});

describe('rider hub gate', () => {
  it('lets the default hub take an untagged order', () => {
    expect(riderMayTakeHub('hub-a', null, 'hub-a')).toBe(true);
    expect(riderMayTakeHub('hub-b', '', 'hub-a')).toBe(false);
  });

  it('refuses an order tagged for another hub', () => {
    expect(riderMayTakeHub('hub-b', 'hub-a', 'hub-a')).toBe(false);
    expect(riderMayTakeHub('hub-a', 'hub-a', 'hub-a')).toBe(true);
  });
});
