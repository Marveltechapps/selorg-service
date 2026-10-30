/** Explicit opt-in for `/api/v1/diag/*`. Off by default in every environment. */
export function isDiagnosticsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.ENABLE_DIAG || '').toLowerCase() === 'true' || env.ENABLE_DIAG === '1';
}
