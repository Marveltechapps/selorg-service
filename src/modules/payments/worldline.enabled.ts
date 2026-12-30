/** True when the online payment gateway is switched on for this deployment. */
export function isEnabled(): boolean {
  const raw = String(process.env.WORLDLINE_ENABLED || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}
