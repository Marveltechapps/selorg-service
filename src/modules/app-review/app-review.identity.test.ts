import {
  APP_REVIEW_OTP,
  APP_REVIEW_PHONE,
  fixedOtpForAppReviewPhone,
  isAppReviewOrderNumber,
  isAppReviewPhone,
  reviewVisibilityClause,
} from './app-review.identity';

describe('app review identity', () => {
  it('returns the fixed OTP only for the review phone', () => {
    expect(fixedOtpForAppReviewPhone(APP_REVIEW_PHONE)).toBe(APP_REVIEW_OTP);
    expect(fixedOtpForAppReviewPhone(`+91${APP_REVIEW_PHONE}`)).toBe(APP_REVIEW_OTP);
    expect(fixedOtpForAppReviewPhone('9811100101')).toBeNull();
    expect(fixedOtpForAppReviewPhone('8667769671')).toBeNull();
    expect(fixedOtpForAppReviewPhone('')).toBeNull();
  });

  it('does not treat a nearby number as the review account', () => {
    expect(isAppReviewPhone('8667769670')).toBe(true);
    expect(isAppReviewPhone('8667769671')).toBe(false);
    expect(isAppReviewPhone('9667769670')).toBe(false);
  });

  it('recognises only the four seeded order numbers', () => {
    expect(isAppReviewOrderNumber('REV-DEMO-0001')).toBe(true);
    expect(isAppReviewOrderNumber('REV-DEMO-0004')).toBe(true);
    expect(isAppReviewOrderNumber('REV-DEMO-0005')).toBe(false);
    expect(isAppReviewOrderNumber('ORD-1001')).toBe(false);
  });

  it('splits list visibility so live viewers never receive demo rows', () => {
    expect(reviewVisibilityClause(false)).toEqual({ isAppReviewDemo: { $ne: true } });
    expect(reviewVisibilityClause(true)).toEqual({ isAppReviewDemo: true });
  });
});
