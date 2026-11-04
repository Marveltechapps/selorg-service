import { resolveInstanceRole, runsBackgroundJobs, runsHttp } from './instance-role';

describe('instance role', () => {
  it('keeps a single process serving HTTP and jobs', () => {
    expect(resolveInstanceRole(undefined)).toBe('all');
    expect(resolveInstanceRole('')).toBe('all');
    expect(resolveInstanceRole('nope')).toBe('all');
    expect(runsHttp('all')).toBe(true);
    expect(runsBackgroundJobs('all')).toBe(true);
  });

  it('splits API replicas from the worker', () => {
    expect(runsHttp('api')).toBe(true);
    expect(runsBackgroundJobs('api')).toBe(false);
    expect(runsHttp('worker')).toBe(false);
    expect(runsBackgroundJobs('worker')).toBe(true);
  });
});
