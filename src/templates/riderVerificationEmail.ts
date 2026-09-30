/**
 * Selorg Rider — email verification (OTP) template.
 */
import { renderWorkforceVerificationEmail, type WorkforceVerificationEmail } from "./workforceVerificationEmail";

export type RiderVerificationEmail = WorkforceVerificationEmail;

export function renderRiderVerificationEmail(params: {
  otp: string;
  expiresInMinutes: number;
  year?: number;
}): RiderVerificationEmail {
  return renderWorkforceVerificationEmail({ ...params, app: "Rider" });
}
