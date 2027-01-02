describe('picker auto-approve default', () => {
  const original = process.env.PICKER_AUTO_APPROVE_AFTER_MS;

  afterEach(() => {
    if (original == null) delete process.env.PICKER_AUTO_APPROVE_AFTER_MS;
    else process.env.PICKER_AUTO_APPROVE_AFTER_MS = original;
    jest.resetModules();
  });

  it('disables picker auto-approval unless a delay is configured', async () => {
    delete process.env.PICKER_AUTO_APPROVE_AFTER_MS;
    jest.resetModules();
    const { pickerConfig } = await import('./picker.config');
    expect(pickerConfig.autoApproveAfterMs).toBeLessThan(0);
  });

  it('honours an explicit demo delay', async () => {
    process.env.PICKER_AUTO_APPROVE_AFTER_MS = '0';
    jest.resetModules();
    const { pickerConfig } = await import('./picker.config');
    expect(pickerConfig.autoApproveAfterMs).toBe(0);
  });
});
