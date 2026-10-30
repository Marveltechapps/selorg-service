/**
 * AUD-09: test-only realtime exports must refuse non-test runtimes.
 */
describe('AUD-09 test-only realtime guards', () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    jest.resetModules();
  });

  it('throws outside NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'development';
    jest.resetModules();
    const rt = await import('./orderRealtime');
    expect(() => rt.__setHhdIoForTests(null)).toThrow(/NODE_ENV=test/);
    expect(() => rt.__setHhdHubResolverForTests(null)).toThrow(/NODE_ENV=test/);
  });

  it('allows calls when NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'test';
    jest.resetModules();
    const rt = await import('./orderRealtime');
    expect(() => rt.__setHhdIoForTests(null)).not.toThrow();
    expect(() => rt.__setHhdHubResolverForTests(null)).not.toThrow();
  });
});
