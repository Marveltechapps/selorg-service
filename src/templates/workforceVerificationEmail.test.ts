import { renderPickerVerificationEmail } from './pickerVerificationEmail';
import { renderRiderVerificationEmail } from './riderVerificationEmail';

describe('workforce verification email templates', () => {
  const params = { otp: '0421', expiresInMinutes: 5, year: 2026 };

  it('renders Picker branding with no Rider wording', () => {
    const email = renderPickerVerificationEmail(params);
    for (const part of [email.subject, email.html, email.text]) {
      expect(part).not.toMatch(/rider/i);
      expect(part).toContain('Selorg Picker');
    }
    expect(email.html).toContain('> Picker</span>');
    expect(email.html).toContain('Verify your email');
    expect(email.html).toContain('Use the verification code below to continue.<br>Enter it in the Selorg Picker app.');
    expect(email.html).toContain('YOUR ONE-TIME CODE');
    expect(email.html).toContain('>0421<');
  });

  it('keeps Rider branding for the Rider app', () => {
    const email = renderRiderVerificationEmail(params);
    expect(email.subject).toBe('Selorg Rider — Your verification code');
    expect(email.html).toContain('Enter it in the Selorg Rider app.');
    expect(email.html).not.toMatch(/picker/i);
  });
});
