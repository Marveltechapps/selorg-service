/**
 * Prints each partner brand's configuration status by variable NAME only — never values.
 * Exits 1 when a brand has blocking problems. Reads env files directly; does not connect to
 * any database or provider.
 *
 *   npm run check:brands
 */
import { BRAND_KEYS, DEFAULT_BRAND, brandEnvReport, getResolvedBrandConfig, loadBrandEnv, readSelorgEnvFile, type BrandKey } from '../config/brands';

const selorg = readSelorgEnvFile();
let blocking = 0;

console.log(`[selorg] default brand; ${Object.keys(selorg).length} variables in its env file (unchanged by this check)`);

for (const key of BRAND_KEYS) {
  if (key === DEFAULT_BRAND) continue;
  const report = brandEnvReport(loadBrandEnv(key, { ...process.env, BRAND_KEY: undefined }), selorg);
  console.log(`\n[${key}] source=${report.source}${report.file ? ` file=${report.file}` : ''}`);
  console.log(`  brand-specific (${report.brandSpecific.length}): ${report.brandSpecific.join(', ') || '-'}`);
  console.log(`  inherited from Selorg — Selorg configuration, NOT ${key} credentials (${report.inheritedFromSelorg.length}):`);
  for (const [category, names] of Object.entries(report.inheritedByCategory)) {
    console.log(`    ${category}: ${names!.join(', ')}`);
  }
  if (report.missing.length) console.log(`  missing vs Selorg (${report.missing.length}): ${report.missing.join(', ')}`);
  console.log(`  problems (${report.problems.length}):`);
  report.problems.forEach((p) => console.log(`    - ${p}`));
  blocking += report.problems.length;

  const resolved = getResolvedBrandConfig(key as Exclude<BrandKey, 'selorg'>, { ...process.env, BRAND_KEY: undefined });
  console.log(`  safe-inherited from Selorg (${resolved.inherited.length}): ${resolved.inherited.join(', ') || '-'}`);
  if (resolved.ignoredProcessKeys.length) {
    console.log(
      `  not used when ${key} is served by the shared Selorg process (one DB connection, row-level tenancy): ${resolved.ignoredProcessKeys.join(', ')}`,
    );
  }
  console.log(`  configuration errors (${resolved.errors.length}):`);
  resolved.errors.forEach((e) => console.log(`    - ${e}`));
  blocking += resolved.errors.length;
}

process.exitCode = blocking > 0 ? 1 : 0;
