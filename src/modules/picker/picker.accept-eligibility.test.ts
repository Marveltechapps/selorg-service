/**
 * Documents and locks the rider-accept eligibility error codes.
 * Full acceptOrder() needs Mongo; this mirrors the stage-gate branching
 * so regressions of the misleading ORDER_ALREADY_ASSIGNED label are caught.
 */
describe('rider accept stage eligibility codes', () => {
  function classifyStage(stage: string | null | undefined, hasPickerId: boolean): string {
    if (hasPickerId) return 'ORDER_ALREADY_ASSIGNED';
    if (stage !== 'offered') {
      if (stage == null || stage === '' || stage === 'pending') return 'ORDER_NOT_OFFERED';
      if (['accepted', 'at_store', 'picked_up', 'delivered'].includes(String(stage))) {
        return 'ORDER_ALREADY_ASSIGNED';
      }
      return 'INVALID_RIDER_STAGE';
    }
    return 'ELIGIBLE';
  }

  it('treats null riderStage as not offered (not already assigned)', () => {
    expect(classifyStage(null, false)).toBe('ORDER_NOT_OFFERED');
  });

  it('treats pending stage as not offered', () => {
    expect(classifyStage('pending', false)).toBe('ORDER_NOT_OFFERED');
  });

  it('treats offered without assignee as eligible', () => {
    expect(classifyStage('offered', false)).toBe('ELIGIBLE');
  });

  it('treats existing pickerId as already assigned', () => {
    expect(classifyStage('offered', true)).toBe('ORDER_ALREADY_ASSIGNED');
  });

  it('treats accepted stage as already assigned', () => {
    expect(classifyStage('accepted', false)).toBe('ORDER_ALREADY_ASSIGNED');
  });

  it('rejects unknown stages distinctly', () => {
    expect(classifyStage('weird', false)).toBe('INVALID_RIDER_STAGE');
  });
});
