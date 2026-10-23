import mongoose, { Schema } from 'mongoose';

/**
 * One API process runs a scheduled job. A crashed holder expires when `lockedUntil` passes.
 */
interface JobLockDoc {
  _id: string;
  lockedUntil: Date;
  owner: string;
}

const jobLockSchema = new Schema<JobLockDoc>(
  {
    _id: { type: String },
    lockedUntil: { type: Date, required: true },
    owner: { type: String, required: true },
  },
  { collection: 'job_locks' },
);

const JobLock = mongoose.models.JobLock || mongoose.model<JobLockDoc>('JobLock', jobLockSchema);

/** Returns false when another instance already holds the lock. */
export async function withJobLock(name: string, ttlMs: number, work: () => Promise<void>): Promise<boolean> {
  const owner = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
  const now = new Date();
  const until = new Date(now.getTime() + Math.max(1000, ttlMs));
  const claimed = await JobLock.findOneAndUpdate(
    { _id: name, lockedUntil: { $lte: now } },
    { $set: { lockedUntil: until, owner } },
    { new: true },
  ).lean<JobLockDoc | null>();

  if (!claimed) {
    try {
      await JobLock.create({ _id: name, lockedUntil: until, owner });
    } catch (err) {
      if ((err as { code?: number }).code === 11000) return false;
      throw err;
    }
  } else if (claimed.owner !== owner) {
    return false;
  }

  try {
    await work();
    return true;
  } finally {
    await JobLock.updateOne({ _id: name, owner }, { $set: { lockedUntil: now } });
  }
}
