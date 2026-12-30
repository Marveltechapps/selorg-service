import { brandAppConfig, brandConfigText } from './app-config.copy';

const mockActive = { id: 'selorg' };
jest.mock('../../config/brand', () => ({ getBrand: () => ({ id: mockActive.id }) }));

const saved = {
  key: 'default',
  branding: {
    splashTitle: 'Avoid poison on your plate',
    splashSubtitle: "India's first lab-tested organic grocery app",
    loginSubtitle: 'Fresh organic groceries delivered',
    splashDurationMs: 1500,
  },
  checkout: {
    emptyCartTitle: "Don't Risk Your Health",
    emptyCartDescription: 'Avoid poison on your plate. Choose clean, organic food for your family.',
    emptyCartCta: 'Browse healthy products',
    tipAmounts: [10, 20],
  },
};

describe('app-config brand wording', () => {
  beforeEach(() => {
    mockActive.id = 'selorg';
  });

  it('leaves Selorg text and config untouched', () => {
    expect(brandConfigText(saved.branding.splashTitle)).toBe(saved.branding.splashTitle);
    expect(brandAppConfig(saved)).toBe(saved);
  });

  it('replaces the saved clean-food defaults for Sodakku', () => {
    mockActive.id = 'sodakku';
    const out = brandAppConfig(saved);
    expect(JSON.stringify(out)).not.toMatch(/organic|poison|healthy|lab-tested/i);
    expect(out.branding.splashDurationMs).toBe(1500);
    expect(out.checkout.tipAmounts).toEqual([10, 20]);
  });

  it('keeps text a Sodakku admin has written', () => {
    mockActive.id = 'sodakku';
    const edited = { branding: { splashTitle: 'Pongal offers are live' } };
    expect(brandAppConfig(edited)).toEqual(edited);
  });

  it('accepts a missing config', () => {
    mockActive.id = 'sodakku';
    expect(brandAppConfig(null)).toBeNull();
    expect(brandAppConfig({})).toEqual({});
  });
});
