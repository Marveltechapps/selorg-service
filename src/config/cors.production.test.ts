/**
 * AUD-05: production CORS must reject localhost / private LAN / Expo unless explicitly allow-listed.
 */
describe('AUD-05 production CORS', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  async function loadCors(nodeEnv: string, allowedOrigins?: string) {
    process.env.NODE_ENV = nodeEnv;
    if (allowedOrigins === undefined) delete process.env.ALLOWED_ORIGINS;
    else process.env.ALLOWED_ORIGINS = allowedOrigins;
    delete process.env.CORS_ORIGIN;
    jest.resetModules();
    return import('./cors');
  }

  it('rejects localhost and LAN in production', async () => {
    const { isAllowedOrigin } = await loadCors('production', 'https://dashboard.selorg.com');
    expect(isAllowedOrigin('http://localhost:5173')).toBe(false);
    expect(isAllowedOrigin('http://127.0.0.1:3333')).toBe(false);
    expect(isAllowedOrigin('http://192.168.1.5:5173')).toBe(false);
    expect(isAllowedOrigin('exp://192.168.1.5:8081')).toBe(false);
  });

  it('allows configured production origins and selorg.com', async () => {
    const { isAllowedOrigin } = await loadCors('production', 'https://ops.example.com');
    expect(isAllowedOrigin('https://dashboard.selorg.com')).toBe(true);
    expect(isAllowedOrigin('https://www.selorg.com')).toBe(true);
    expect(isAllowedOrigin('https://ops.example.com')).toBe(true);
    expect(isAllowedOrigin('https://evil.example')).toBe(false);
    expect(isAllowedOrigin('http://www.selorg.com')).toBe(false);
  });

  it('allows localhost in development', async () => {
    const { isAllowedOrigin } = await loadCors('development');
    expect(isAllowedOrigin('http://localhost:5173')).toBe(true);
    expect(isAllowedOrigin('http://192.168.1.5:5173')).toBe(true);
  });
});
