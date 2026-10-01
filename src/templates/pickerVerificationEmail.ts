/**
 * Selorg Picker — email verification (OTP) template.
 */
import { renderWorkforceVerificationEmail, type WorkforceVerificationEmail } from "./workforceVerificationEmail";

export type PickerVerificationEmail = WorkforceVerificationEmail;

export function renderPickerVerificationEmail(params: {
  otp: string;
  expiresInMinutes: number;
  year?: number;
}): PickerVerificationEmail {
  return renderWorkforceVerificationEmail({ ...params, app: "Picker" });
}
