/**
 * Phase 14 — ALLOW_HHD_TEST_OTP security unit tests (mocked; no SMS/email).
 */
import {
  APPROVED_HHD_TEST_USER_ID,
  assertApprovedHhdUserOwnsMobile,
  evaluateHhdStagingTestOtpGate,
  mongoDbNameFromUri,
  normalizeHhdMobile,
} from './hhd.staging-test-otp';

jest.mock('./hhd.models', () => ({
  HHDUser: {
    findById: jest.fn(),
  },
}));

import { HHDUser } from './hhd.models';

const APPROVED = APPROVED_HHD_TEST_USER_ID;
const MOBILE = '9500000090';
const OTP = '4321';

function stagingEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    NODE_ENV: 'development',
    ALLOW_HHD_TEST_OTP: 'true',
    HHD_OTP_TEST_USER_ID: APPROVED,
    HHD_OTP_TEST_MOBILE: MOBILE,
    HHD_OTP_TEST_OTP: OTP,
    PORT: '3334',
    MONGO_URI: 'mongodb://127.0.0.1:27017/selorg_test_02',
    ...overrides,
  };
}

function leanFind(result: unknown) {
  return {
    select: () => ({
      lean: () => Promise.resolve(result),
    }),
  };
}

describe('normalizeHhdMobile / mongoDbNameFromUri', () => {
  it('normalizes to last 10 digits', () => {
    expect(normalizeHhdMobile('+91 95000 00090')).toBe('9500000090');
  });

  it('extracts DB name from URI', () => {
    expect(mongoDbNameFromUri('mongodb+srv://u:p@h/selorg_test_02?x=1')).toBe('selorg_test_02');
    expect(mongoDbNameFromUri(undefined)).toBeNull();
  });
});

describe('evaluateHhdStagingTestOtpGate', () => {
  it('1. ALLOW_HHD_TEST_OTP=false → disabled', () => {
    const r = evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ ALLOW_HHD_TEST_OTP: 'false' }));
    expect(r).toEqual({ ok: false, reason: 'flag_disabled' });
  });

  it('1b. flag missing → disabled by default', () => {
    const r = evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ ALLOW_HHD_TEST_OTP: undefined }));
    expect(r).toEqual({ ok: false, reason: 'flag_disabled' });
  });

  it('2. missing mobile/OTP config → rejected', () => {
    expect(
      evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ HHD_OTP_TEST_MOBILE: '', HHD_OTP_TEST_OTP: '' })),
    ).toEqual({ ok: false, reason: 'mobile_or_otp_config_invalid' });
    expect(
      evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ HHD_OTP_TEST_OTP: '12' })),
    ).toEqual({ ok: false, reason: 'mobile_or_otp_config_invalid' });
  });

  it('3. incorrect HHD user ID → rejected', () => {
    const r = evaluateHhdStagingTestOtpGate(
      MOBILE,
      stagingEnv({ HHD_OTP_TEST_USER_ID: 'aaaaaaaaaaaaaaaaaaaaaaaa' }),
    );
    expect(r).toEqual({ ok: false, reason: 'user_id_not_approved' });
  });

  it('3b. empty user ID → rejected', () => {
    expect(
      evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ HHD_OTP_TEST_USER_ID: '' })),
    ).toEqual({ ok: false, reason: 'user_id_not_approved' });
  });

  it('4. incorrect mobile number → rejected', () => {
    const r = evaluateHhdStagingTestOtpGate('9500000099', stagingEnv());
    expect(r).toEqual({ ok: false, reason: 'mobile_mismatch' });
  });

  it('5. another account mobile cannot pass env gate', () => {
    expect(evaluateHhdStagingTestOtpGate('9111111111', stagingEnv())).toEqual({
      ok: false,
      reason: 'mobile_mismatch',
    });
  });

  it('9. production environment → always forbidden', () => {
    const r = evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ NODE_ENV: 'production' }));
    expect(r).toEqual({ ok: false, reason: 'production_forbidden' });
  });

  it('port must be 3334 (fail closed if missing/wrong)', () => {
    expect(evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ PORT: '3000' }))).toEqual({
      ok: false,
      reason: 'port_not_3334',
    });
    expect(evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ PORT: '' }))).toEqual({
      ok: false,
      reason: 'port_not_3334',
    });
  });

  it('mongo DB must be selorg_test_02 (fail closed)', () => {
    expect(
      evaluateHhdStagingTestOtpGate(
        MOBILE,
        stagingEnv({ MONGO_URI: 'mongodb://127.0.0.1:27017/selorg_prod' }),
      ),
    ).toEqual({ ok: false, reason: 'mongo_db_not_selorg_test_02' });
    expect(evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv({ MONGO_URI: '' }))).toEqual({
      ok: false,
      reason: 'mongo_db_not_selorg_test_02',
    });
  });

  it('passes only when every restriction matches (OTP value for storage only)', () => {
    const r = evaluateHhdStagingTestOtpGate(MOBILE, stagingEnv());
    expect(r).toEqual({ ok: true, otp: OTP, userId: APPROVED });
  });
});

describe('assertApprovedHhdUserOwnsMobile', () => {
  beforeEach(() => {
    jest.mocked(HHDUser.findById).mockReset();
  });

  it('5b. rejects non-approved user id even if DB would match', async () => {
    const r = await assertApprovedHhdUserOwnsMobile('bbbbbbbbbbbbbbbbbbbbbbbb', MOBILE);
    expect(r).toEqual({ ok: false, reason: 'user_id_not_approved' });
    expect(HHDUser.findById).not.toHaveBeenCalled();
  });

  it('rejects missing user', async () => {
    jest.mocked(HHDUser.findById).mockReturnValue(leanFind(null) as never);
    expect(await assertApprovedHhdUserOwnsMobile(APPROVED, MOBILE)).toEqual({
      ok: false,
      reason: 'user_not_found',
    });
  });

  it('rejects inactive user', async () => {
    jest.mocked(HHDUser.findById).mockReturnValue(
      leanFind({ mobile: MOBILE, isActive: false }) as never,
    );
    expect(await assertApprovedHhdUserOwnsMobile(APPROVED, MOBILE)).toEqual({
      ok: false,
      reason: 'user_inactive',
    });
  });

  it('4b. rejects when DB mobile differs from request', async () => {
    jest.mocked(HHDUser.findById).mockReturnValue(
      leanFind({ mobile: '9111111111', isActive: true }) as never,
    );
    expect(await assertApprovedHhdUserOwnsMobile(APPROVED, MOBILE)).toEqual({
      ok: false,
      reason: 'mobile_not_owned_by_user',
    });
  });

  it('allows only approved user owning the request mobile', async () => {
    jest.mocked(HHDUser.findById).mockReturnValue(
      leanFind({ mobile: `+91${MOBILE}`, isActive: true }) as never,
    );
    expect(await assertApprovedHhdUserOwnsMobile(APPROVED, MOBILE)).toEqual({ ok: true });
  });
});

describe('10. isolation from customer/picker/rider OTP', () => {
  it('module exports only HHD-scoped helpers (no customer/picker coupling)', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('./hhd.staging-test-otp');
    expect(mod.APPROVED_HHD_TEST_USER_ID).toBe(APPROVED);
    expect(typeof mod.evaluateHhdStagingTestOtpGate).toBe('function');
    expect(typeof mod.assertApprovedHhdUserOwnsMobile).toBe('function');
    expect(mod).not.toHaveProperty('ALLOW_CUSTOMER_TEST_OTP');
  });
});
