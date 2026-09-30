import { sendTransactionalEmail, type EmailResult } from '../../services/email.service';
import { logger } from '../../utils/logger';

/**
 * Thin ports of legacy `admin/services/userOnboardingEmailService.js` — reduced to the
 * generic `sendTransactionalEmail` primitive instead of the legacy's own bespoke templates
 * per [[project_selorg_service_migration]]'s established pattern (cross-cutting email
 * delivery lives in `services/email.service.ts`, not per-module). All calls are
 * fire-and-forget from the caller's perspective; failures are logged, never thrown.
 */

/** Verification code for the person whose account is being created. */
export async function sendAdminUserOtpEmail(params: {
  to: string;
  otp: string;
  expiresInMinutes: number;
  newUserName: string;
  newUserEmail: string;
}): Promise<EmailResult> {
  try {
    return await sendTransactionalEmail({
      to: params.to,
      subject: 'Your Selorg verification code',
      text: `Hi ${params.newUserName}, a Selorg admin is creating your dashboard account for ${params.newUserEmail}. Your verification code is ${params.otp}. It expires in ${params.expiresInMinutes} minutes. Share this code with the admin so they can finish creating your account. Your user ID and password will be emailed to you after that.`,
    });
  } catch (err) {
    logger.warn('sendAdminUserOtpEmail failed', { error: (err as Error).message, to: params.to });
    return { sent: false, configured: true, userMessage: (err as Error).message || 'Unable to send the verification code.' };
  }
}

/** Login details for the new user, sent to their own mailbox. */
export async function sendAdminUserCreatedEmail(params: {
  to: string;
  name: string;
  roleName: string;
  department?: string;
  uniqueId: string;
  loginEmail: string;
  password: string;
}): Promise<EmailResult> {
  const text = [
    `Hi ${params.name},`,
    '',
    'Your Selorg dashboard account is ready.',
    '',
    `User ID: ${params.uniqueId}`,
    `Login email: ${params.loginEmail}`,
    `Password: ${params.password}`,
    `Role: ${params.roleName}${params.department ? ` (${params.department})` : ''}`,
    '',
    'Sign in with this email and password. Change the password after your first login.',
  ].join('\n');
  try {
    return await sendTransactionalEmail({
      to: params.to,
      subject: 'Your Selorg login ID and password',
      text,
    });
  } catch (err) {
    logger.warn('sendAdminUserCreatedEmail failed', { error: (err as Error).message, to: params.to });
    return { sent: false, configured: true, userMessage: (err as Error).message || 'Unable to send the login email.' };
  }
}

export async function sendAdminCreationConfirmationEmail(params: {
  to?: string;
  createdUserEmail: string;
  createdUserName: string;
  roleName: string;
  department?: string;
}): Promise<void> {
  if (!params.to) return;
  try {
    await sendTransactionalEmail({
      to: params.to,
      subject: 'New admin user created',
      text: `You created a new dashboard user: ${params.createdUserName} <${params.createdUserEmail}>, role "${params.roleName}"${
        params.department ? ` in ${params.department}` : ''
      }.`,
    });
  } catch (err) {
    logger.warn('sendAdminCreationConfirmationEmail failed', { error: (err as Error).message, to: params.to });
  }
}

export async function sendAdminPasswordResetEmail(params: {
  to: string;
  name: string;
  temporaryPassword: string;
}): Promise<void> {
  try {
    await sendTransactionalEmail({
      to: params.to,
      subject: 'Your Selorg admin password has been reset',
      text: `Hi ${params.name}, your dashboard password has been reset. Temporary password: ${params.temporaryPassword}. Please log in and change it immediately.`,
    });
  } catch (err) {
    logger.warn('sendAdminPasswordResetEmail failed', { error: (err as Error).message, to: params.to });
  }
}
