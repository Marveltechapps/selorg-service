import {
  APP_REVIEW_HHD_PHONE,
  APP_REVIEW_OTP,
  APP_REVIEW_PICKER_PHONE,
  APP_REVIEW_RIDER_PHONE,
  fixedOtpForAppReviewPhone,
  isAppReviewHhdPhone,
  isAppReviewOrderNumber,
  isAppReviewPhone,
  reviewVisibilityClause,
  reviewWorkforceRoleForPhone,
} from './app-review.identity';

describe('app review identity', () => {
  it('returns the fixed OTP only for the three review phones', () => {
    expect(fixedOtpForAppReviewPhone(APP_REVIEW_HHD_PHONE)).toBe(APP_REVIEW_OTP);
    expect(fixedOtpForAppReviewPhone(`+91${APP_REVIEW_PICKER_PHONE}`)).toBe(APP_REVIEW_OTP);
    expect(fixedOtpForAppReviewPhone(APP_REVIEW_RIDER_PHONE)).toBe(APP_REVIEW_OTP);
    expect(fixedOtpForAppReviewPhone('9811100101')).toBeNull();
    expect(fixedOtpForAppReviewPhone('8667769671')).toBeNull();
    expect(fixedOtpForAppReviewPhone('')).toBeNull();
  });

  it('assigns each review phone to one app', () => {
    expect(isAppReviewHhdPhone(APP_REVIEW_HHD_PHONE)).toBe(true);
    expect(isAppReviewHhdPhone(APP_REVIEW_PICKER_PHONE)).toBe(false);
    expect(reviewWorkforceRoleForPhone(APP_REVIEW_PICKER_PHONE)).toBe('picker');
    expect(reviewWorkforceRoleForPhone(APP_REVIEW_RIDER_PHONE)).toBe('rider');
    expect(reviewWorkforceRoleForPhone(APP_REVIEW_HHD_PHONE)).toBeNull();
    expect(isAppReviewPhone('8667769671')).toBe(false);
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
