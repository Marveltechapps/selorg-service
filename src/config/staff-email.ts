/**
 * Optional restriction on the email domain of new dashboard accounts.
 *
 * STAFF_EMAIL_DOMAINS is a comma-separated list of approved domains. Unset or
 * blank means no restriction, which is how every deployment behaved before it
 * existed. Subdomains are separate domains and must be listed themselves.
 *
 * It applies when an account is created, never at sign-in, so turning it on
 * cannot lock out an existing account.
 */
export function staffEmailDomains(env: NodeJS.ProcessEnv = process.env): string[] {
  return String(env.STAFF_EMAIL_DOMAINS ?? '')
    .split(',')
    .map((d) => d.trim().toLowerCase().replace(/^@/, ''))
    .filter(Boolean);
}

export function isStaffEmailAllowed(email: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const domains = staffEmailDomains(env);
  if (!domains.length) return true;
  const value = email.trim().toLowerCase();
  return domains.includes(value.slice(value.lastIndexOf('@') + 1));
}

/** For zod `.refine(isStaffEmailAllowed, staffEmailError)`; read per request, not at import. */
export const staffEmailError = {
  error: () => `Use a staff email address on ${staffEmailDomains().map((d) => `@${d}`).join(' or ')}`,
};
