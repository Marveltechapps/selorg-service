/**
 * Draft / publish for the Home Page Builder. The builder edits the live collections (the draft);
 * Publish snapshots the builder-owned rows and the customer home is served from that snapshot.
 * Rows that no builder section owns (mastersheet-only product lists, slot banners) stay live.
 * Until the first publish the customer home keeps reading the draft, as before.
 */
import crypto from 'crypto';
import mongoose, { Schema } from 'mongoose';
import { AppError } from '../../utils/AppError';
import { recordAuditLog } from '../../services/audit.service';
import { Banner } from '../banners/banners.model';
import { HomeConfig, HomeSection, HomeSectionDefinition } from './home.models';

type Row = Record<string, unknown> & { _id: mongoose.Types.ObjectId };

interface IHomePublication {
  key: string;
  version: number;
  publishedAt: Date;
  publishedById?: string | null;
  publishedByName?: string;
  fingerprint: string;
  definitions: Row[];
  homeSections: Row[];
  banners: Row[];
}

const publicationSchema = new Schema(
  {
    key: { type: String, default: 'main', unique: true },
    version: { type: Number, default: 0 },
    publishedAt: { type: Date, required: true },
    publishedById: { type: String, default: null },
    publishedByName: { type: String, default: '' },
    fingerprint: { type: String, default: '' },
    definitions: { type: [Schema.Types.Mixed], default: [] },
    homeSections: { type: [Schema.Types.Mixed], default: [] },
    banners: { type: [Schema.Types.Mixed], default: [] },
  },
  { timestamps: true, minimize: false },
);

export const HomePublication =
  (mongoose.models.CustomerHomePublication as mongoose.Model<IHomePublication>) ||
  mongoose.model<IHomePublication>('CustomerHomePublication', publicationSchema, 'customer_home_publications');

export interface PublishActor {
  userId?: string;
  name?: string;
  ipAddress?: string;
  userAgent?: string;
}

/** What the customer home reads once something has been published. */
export interface PublishedHomeSource {
  version: number;
  definitions: Row[];
  /** Product-list rows owned by a published or draft builder section, by sectionKey. */
  ownedSections: Map<string, Row>;
  /** Section keys whose product list comes from the snapshot instead of the live row. */
  ownedKeys: Set<string>;
  banners: Map<string, Row>;
}

const CACHE_MS = 10_000;
let cache: { at: number; value: PublishedHomeSource | null } | null = null;

function invalidate(): void {
  cache = null;
}

async function draftRows() {
  const definitions = (await HomeSectionDefinition.find().sort({ order: 1, createdAt: 1 }).lean()) as unknown as Row[];
  const keys = definitions.map((d) => String(d.key));
  const homeSections = (await HomeSection.find({ sectionKey: { $in: keys } }).lean()) as unknown as Row[];
  const bannerIds = new Set<string>();
  for (const row of [...definitions, ...homeSections]) {
    for (const id of (row.bannerIds as unknown[]) || []) bannerIds.add(String(id));
    if (row.bannerId) bannerIds.add(String(row.bannerId));
  }
  const banners = bannerIds.size
    ? ((await Banner.find({ _id: { $in: [...bannerIds].filter((id) => mongoose.isValidObjectId(id)) } }).lean()) as unknown as Row[])
    : [];
  return { definitions, homeSections, banners };
}

const VOLATILE = new Set(['createdAt', 'updatedAt', '__v']);

function canonical(value: unknown): unknown {
  if (value instanceof mongoose.Types.ObjectId) return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .filter((k) => !VOLATILE.has(k))
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = canonical((value as Record<string, unknown>)[k]);
        return acc;
      }, {});
  }
  return value;
}

function fingerprintOf(rows: { definitions: Row[]; homeSections: Row[]; banners: Row[] }): string {
  const sortById = (list: Row[]) => [...list].sort((a, b) => String(a._id).localeCompare(String(b._id)));
  const body = JSON.stringify(
    canonical({
      definitions: sortById(rows.definitions),
      homeSections: sortById(rows.homeSections),
      banners: sortById(rows.banners),
    }),
  );
  return crypto.createHash('sha256').update(body).digest('hex');
}

/** Rebuilds ObjectIds/Dates that Mixed storage keeps as BSON but JSON snapshots would flatten. */
function revive(row: Row): Row {
  return { ...row, _id: new mongoose.Types.ObjectId(String(row._id)) };
}

function rewriteTree(value: unknown, matches: (url: string) => boolean, nextUrl: string): unknown {
  if (typeof value === 'string') return matches(value) ? nextUrl : value;
  if (value instanceof Date || value instanceof mongoose.Types.ObjectId) return value;
  if (Array.isArray(value)) return value.map((item) => rewriteTree(item, matches, nextUrl));
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      out[key] = rewriteTree(child, matches, nextUrl);
    }
    return out;
  }
  return value;
}

/**
 * Media-library replacements must show on the customer home immediately.
 * The published snapshot is what the web app and customer app read, so the
 * new URL is written there and the publish fingerprint is refreshed from the
 * live rows (already updated by the caller).
 */
export async function syncPublishedImageUrl(matches: (url: string) => boolean, nextUrl: string): Promise<void> {
  const pub = await HomePublication.findOne({ key: 'main' });
  if (pub) {
    pub.banners = rewriteTree(pub.banners, matches, nextUrl) as Row[];
    pub.definitions = rewriteTree(pub.definitions, matches, nextUrl) as Row[];
    pub.homeSections = rewriteTree(pub.homeSections, matches, nextUrl) as Row[];
    pub.markModified('banners');
    pub.markModified('definitions');
    pub.markModified('homeSections');
    pub.fingerprint = fingerprintOf(await draftRows());
    await pub.save();
  }
  await HomeConfig.updateOne({ key: 'main' }, { $inc: { contentRevision: 1 }, $setOnInsert: { key: 'main' } }, { upsert: true });
  invalidate();
}

export async function getPublishedHomeSource(): Promise<PublishedHomeSource | null> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.value;
  const pub = await HomePublication.findOne({ key: 'main' }).lean();
  let value: PublishedHomeSource | null = null;
  if (pub) {
    const draftKeys = (await HomeSectionDefinition.find().select('key').lean()).map((d) => String(d.key));
    const ownedKeys = new Set([...pub.definitions.map((d) => String(d.key)), ...draftKeys]);
    value = {
      version: pub.version,
      definitions: [...pub.definitions].sort((a, b) => Number(a.order ?? 0) - Number(b.order ?? 0)),
      ownedSections: new Map(pub.homeSections.map((s) => [String(s.sectionKey), s])),
      ownedKeys,
      banners: new Map(pub.banners.map((b) => [String(b._id), b])),
    };
  }
  cache = { at: Date.now(), value };
  return value;
}

export interface PublishState {
  published: boolean;
  version: number;
  lastPublishedAt: string | null;
  lastPublishedBy: string | null;
  hasUnpublishedChanges: boolean;
}

export async function getPublishState(): Promise<PublishState> {
  const pub = await HomePublication.findOne({ key: 'main' }).select('version publishedAt publishedByName fingerprint').lean();
  const fingerprint = fingerprintOf(await draftRows());
  return {
    published: Boolean(pub),
    version: pub?.version ?? 0,
    lastPublishedAt: pub?.publishedAt ? new Date(pub.publishedAt).toISOString() : null,
    lastPublishedBy: pub?.publishedByName || null,
    hasUnpublishedChanges: !pub || pub.fingerprint !== fingerprint,
  };
}

function audit(action: string, actor: PublishActor, details: Record<string, unknown>) {
  return recordAuditLog({
    module: 'cms-home',
    action,
    entityType: 'HomePage',
    entityId: 'main',
    userId: actor.userId,
    ipAddress: actor.ipAddress,
    userAgent: actor.userAgent,
    severity: 'warning',
    details,
  }).catch(() => undefined);
}

export async function publishHome(actor: PublishActor): Promise<PublishState> {
  const rows = await draftRows();
  const active = rows.definitions.filter((d) => d.isActive !== false);
  if (!active.length) throw AppError.badRequest('Add or enable at least one section before publishing.');

  const fingerprint = fingerprintOf(rows);
  const previous = await HomePublication.findOne({ key: 'main' }).select('version publishedAt fingerprint').lean();
  if (previous && previous.fingerprint === fingerprint) {
    throw AppError.conflict('There are no unpublished changes.', 'NOTHING_TO_PUBLISH');
  }
  const publishedAt = new Date();
  const version = (previous?.version ?? 0) + 1;
  const updated = await HomePublication.findOneAndUpdate(
    { key: 'main', version: previous?.version ?? { $exists: false } },
    {
      $set: {
        version,
        publishedAt,
        publishedById: actor.userId ?? null,
        publishedByName: actor.name || '',
        fingerprint,
        definitions: rows.definitions,
        homeSections: rows.homeSections,
        banners: rows.banners,
      },
    },
    { upsert: !previous, new: true },
  ).catch((err: { code?: number }) => {
    if (err?.code === 11000) return null;
    throw err;
  });
  if (!updated) throw AppError.conflict('Someone else published at the same time. Refresh and try again.', 'PUBLISH_CONFLICT');

  await HomeConfig.updateOne({ key: 'main' }, { $inc: { contentRevision: 1 }, $setOnInsert: { key: 'main' } }, { upsert: true });
  invalidate();
  await audit('home_publish', actor, {
    old: previous ? { version: previous.version, publishedAt: previous.publishedAt } : null,
    new: { version, publishedAt, sections: active.length },
  });
  return getPublishState();
}

/** Discards unpublished builder edits: the draft rows are put back exactly as last published. */
export async function revertHomeToPublished(actor: PublishActor): Promise<PublishState & { restored: number; removed: number }> {
  const pub = await HomePublication.findOne({ key: 'main' }).lean();
  if (!pub) throw AppError.conflict('Nothing has been published yet, so there is no version to revert to.', 'NOTHING_PUBLISHED');
  const draft = await draftRows();
  if (fingerprintOf(draft) === pub.fingerprint) {
    throw AppError.conflict('The builder already matches the last published version.', 'NO_UNPUBLISHED_CHANGES');
  }

  const keepDefs = new Set(pub.definitions.map((d) => String(d._id)));
  const extraDefs = draft.definitions.filter((d) => !keepDefs.has(String(d._id)));
  const keepSections = new Set(pub.homeSections.map((s) => String(s._id)));
  const extraSections = draft.homeSections.filter((s) => !keepSections.has(String(s._id)));
  const keepBanners = new Set(pub.banners.map((b) => String(b._id)));
  const extraBanners = draft.banners.filter((b) => !keepBanners.has(String(b._id)));

  if (extraDefs.length) await HomeSectionDefinition.deleteMany({ _id: { $in: extraDefs.map((d) => d._id) } });
  if (extraSections.length) await HomeSection.deleteMany({ _id: { $in: extraSections.map((s) => s._id) } });
  if (extraBanners.length) {
    await Banner.updateMany({ _id: { $in: extraBanners.map((b) => b._id) }, bannerType: 'home_builder' }, { $set: { isActive: false } });
  }
  const replace = (rows: Row[]) =>
    rows.map((row) => ({ replaceOne: { filter: { _id: row._id }, replacement: revive(row), upsert: true } }));
  if (pub.definitions.length) await HomeSectionDefinition.collection.bulkWrite(replace(pub.definitions));
  if (pub.homeSections.length) await HomeSection.collection.bulkWrite(replace(pub.homeSections));
  if (pub.banners.length) await Banner.collection.bulkWrite(replace(pub.banners));

  invalidate();
  await audit('home_revert', actor, {
    old: { definitions: draft.definitions.length, unpublished: true },
    new: { version: pub.version, definitions: pub.definitions.length },
    removedSections: extraDefs.map((d) => String(d.key)),
  });
  const state = await getPublishState();
  return { ...state, restored: pub.definitions.length, removed: extraDefs.length };
}
