import mongoose from 'mongoose';
import { PickerUser, PickerTransaction } from '../picker/picker.models';
import { AppError } from '../../utils/AppError';
import { WorkforcePayoutRun, type IPayoutRunLine, type IWorkforcePayoutRun, type PayoutWorkforce } from './workforce-payout-run.model';

const HUB_OFFSET_MS = 330 * 60000;
const DAY_MS = 86400000;
const HELD_STATUSES = new Set(['SUSPENDED', 'BLOCKED']);
const PAYABLE_STATUSES = ['ACTIVE', 'SUSPENDED', 'BLOCKED', 'INACTIVE'];

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Monday 00:00 → next Monday 00:00 in hub time (IST), as UTC instants. */
export function weekBounds(weekKey: string): { start: Date; end: Date } {
  const [y, m, d] = weekKey.split('-').map(Number);
  const start = new Date(Date.UTC(y!, m! - 1, d!) - HUB_OFFSET_MS);
  return { start, end: new Date(start.getTime() + 7 * DAY_MS) };
}

/** ISO-8601 week code for the Monday, e.g. RUN-2026-W40. */
export function runCodeFor(weekKey: string): string {
  const monday = new Date(`${weekKey}T00:00:00Z`);
  const thursday = new Date(monday.getTime() + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  const week = Math.floor((thursday.getTime() - jan1) / (7 * DAY_MS)) + 1;
  return `RUN-${year}-W${String(week).padStart(2, '0')}`;
}

/** "29 Sep – 5 Oct 2026" */
export function cycleLabel(weekKey: string): string {
  const monday = new Date(`${weekKey}T00:00:00Z`);
  const sunday = new Date(monday.getTime() + 6 * DAY_MS);
  const fmt = (d: Date, withYear: boolean) =>
    d.toLocaleDateString('en-IN', { timeZone: 'UTC', day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}) });
  return `${fmt(monday, false)} – ${fmt(sunday, true)}`;
}

/** Monday (hub date) of the most recent fully closed week. */
export function lastClosedWeekKey(now: Date = new Date()): string {
  const hubNow = new Date(now.getTime() + HUB_OFFSET_MS);
  const dow = (hubNow.getUTCDay() + 6) % 7;
  const thisMonday = Date.UTC(hubNow.getUTCFullYear(), hubNow.getUTCMonth(), hubNow.getUTCDate()) - dow * DAY_MS;
  return new Date(thisMonday - 7 * DAY_MS).toISOString().slice(0, 10);
}

interface WorkerRow { _id: mongoose.Types.ObjectId; name?: string; phone?: string; phoneIsPlaceholder?: boolean; status?: string; currentLocationId?: string }
interface LedgerRow { _id: mongoose.Types.ObjectId; credits: number; debits: number; entries: number }

/** One line per worker with ledger activity; suspended/blocked workers are held, not paid. */
export function buildRunLines(workers: WorkerRow[], ledger: LedgerRow[], workforce: PayoutWorkforce): IPayoutRunLine[] {
  const byId = new Map(workers.map((w) => [String(w._id), w]));
  const lines: IPayoutRunLine[] = [];
  for (const row of ledger) {
    const w = byId.get(String(row._id));
    if (!w) continue;
    const gross = round2(row.credits);
    const deductions = round2(row.debits);
    if (gross === 0 && deductions === 0) continue;
    const status = String(w.status || '');
    const onHold = HELD_STATUSES.has(status);
    const label = workforce === 'rider' ? 'Rider' : 'Picker';
    lines.push({
      userId: w._id,
      name: String(w.name || '').trim() || `${label} ···${String(w._id).slice(-4).toUpperCase()}`,
      phone: !w.phoneIsPlaceholder && w.phone ? String(w.phone) : null,
      storeKey: w.currentLocationId ? String(w.currentLocationId) : null,
      entries: row.entries,
      gross,
      deductions,
      net: round2(Math.max(0, gross - deductions)),
      onHold,
      holdReason: onHold ? `Account ${status.toLowerCase()}` : null,
    });
  }
  return lines.sort((a, b) => b.net - a.net || a.name.localeCompare(b.name));
}

export function runTotals(lines: IPayoutRunLine[]) {
  const payable = lines.filter((l) => !l.onHold);
  const held = lines.filter((l) => l.onHold);
  return {
    people: lines.length,
    heldCount: held.length,
    gross: round2(lines.reduce((s, l) => s + l.gross, 0)),
    deductions: round2(lines.reduce((s, l) => s + l.deductions, 0)),
    net: round2(payable.reduce((s, l) => s + l.net, 0)),
    heldNet: round2(held.reduce((s, l) => s + l.net, 0)),
  };
}

interface Actor { id?: string; name?: string | null }

export async function generatePayoutRun(weekKey: string, workforce: PayoutWorkforce, actor: Actor, now: Date = new Date()): Promise<IWorkforcePayoutRun> {
  const { start, end } = weekBounds(weekKey);
  if (end.getTime() > now.getTime()) {
    throw new AppError('This week has not closed yet. Runs can be generated after Sunday 23:59.', 400, 'WEEK_NOT_CLOSED');
  }
  if (await WorkforcePayoutRun.exists({ workforce, weekKey })) {
    throw AppError.conflict(`A ${workforce} payout run for ${cycleLabel(weekKey)} already exists`, 'DUPLICATE_RUN');
  }

  const workers = await PickerUser.find({
    workforceRole: workforce === 'rider' ? 'rider' : { $ne: 'rider' },
    status: { $in: PAYABLE_STATUSES },
  }).select('_id name phone phoneIsPlaceholder status currentLocationId').lean() as unknown as WorkerRow[];
  const ledger = workers.length
    ? await PickerTransaction.aggregate<LedgerRow>([
      { $match: { userId: { $in: workers.map((w) => w._id) }, status: 'completed', createdAt: { $gte: start, $lt: end } } },
      {
        $group: {
          _id: '$userId',
          credits: { $sum: { $cond: [{ $eq: ['$type', 'credit'] }, '$amount', 0] } },
          debits: { $sum: { $cond: [{ $eq: ['$type', 'debit'] }, '$amount', 0] } },
          entries: { $sum: 1 },
        },
      },
    ])
    : [];

  const lines = buildRunLines(workers, ledger, workforce);
  if (lines.length === 0) {
    throw new AppError(`No ${workforce} earnings were recorded for ${cycleLabel(weekKey)}`, 400, 'NO_EARNINGS');
  }

  try {
    return await WorkforcePayoutRun.create({
      runCode: runCodeFor(weekKey),
      workforce,
      weekKey,
      periodStart: start,
      periodEnd: end,
      lines,
      ...runTotals(lines),
      status: 'awaiting_approval',
      generatedBy: actor.id ?? null,
      generatedByName: actor.name ?? null,
    });
  } catch (err) {
    if ((err as { code?: number }).code === 11000) {
      throw AppError.conflict(`A ${workforce} payout run for ${cycleLabel(weekKey)} already exists`, 'DUPLICATE_RUN');
    }
    throw err;
  }
}

export async function approvePayoutRun(id: string, actor: Actor): Promise<IWorkforcePayoutRun> {
  if (!mongoose.isValidObjectId(id)) throw AppError.badRequest('Invalid payout run id');
  const run = await WorkforcePayoutRun.findOneAndUpdate(
    { _id: id, status: 'awaiting_approval' },
    { $set: { status: 'approved', approvedAt: new Date(), approvedBy: actor.id ?? null, approvedByName: actor.name ?? null } },
    { new: true },
  );
  if (run) return run;
  if (!(await WorkforcePayoutRun.exists({ _id: id }))) throw AppError.notFound('Payout run', id);
  throw AppError.conflict('This payout run is already approved', 'ALREADY_APPROVED');
}

const inr = (n: number) => `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

/** Row shape the Weekly Payout Runs board renders. */
export function toRunRow(run: Pick<IWorkforcePayoutRun, 'runCode' | 'workforce' | 'weekKey' | 'people' | 'heldCount' | 'gross' | 'deductions' | 'net' | 'heldNet' | 'status' | 'createdAt' | 'approvedAt' | 'approvedByName' | 'generatedByName'> & { _id?: unknown }) {
  const approved = run.status === 'approved';
  return {
    id: String(run._id),
    run: run.runCode,
    cycle: cycleLabel(run.weekKey),
    weekStart: run.weekKey,
    workforce: run.workforce === 'rider' ? 'Riders' : 'Pickers',
    people: String(run.people),
    heldCount: run.heldCount,
    gross: inr(run.gross),
    deductions: inr(run.deductions),
    net: inr(run.net),
    heldNet: inr(run.heldNet),
    netAmount: run.net,
    status: approved ? { label: 'Approved', tone: 'green' } : { label: 'Awaiting approval', tone: 'amber' },
    tab: approved ? 'Completed runs' : 'Current run',
    generatedBy: run.generatedByName ?? null,
    generatedAt: run.createdAt,
    approvedBy: run.approvedByName ?? null,
    approvedAt: run.approvedAt ?? null,
  };
}
