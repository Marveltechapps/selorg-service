/**
 * Repair live home layout from the REAL master sheet's "Home Page Content" tab.
 * Mirrors the FIXED processHomePageContent logic (blank Section Type continuation
 * rows + per-row banner keys) so the DB matches what a re-upload will produce.
 * Run: node scripts\_repair_home_from_sheet.js
 */
require('dotenv').config();
const mongoose = require('mongoose');
const XLSX = require('xlsx');

const FILE = process.argv[2] || 'C:\\Users\\lmbac\\Downloads\\Selorg_Final_mastersheet_updated_with_order_limits.xlsx';

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function extractBannerCodes(...texts) {
  const out = [];
  for (const text of texts) {
    if (!text) continue;
    for (const ref of String(text).split(/[,\n\r;/|]+/).map((r) => r.trim()).filter(Boolean)) {
      if (!/^Ban-?\s*\d+/i.test(ref) && !/^Ban\d+/i.test(ref)) continue;
      const normalizedId = ref.replace(/^Ban\s*/i, 'Ban-').replace(/^Ban-+/i, 'Ban-').replace(/\s+/g, '');
      const normRef = normalizedId.replace(/^Ban-0*/i, 'Ban-').replace(/^Ban-(\d)$/, 'Ban-00$1').replace(/^Ban-(\d\d)$/, 'Ban-0$1');
      out.push(normRef);
    }
  }
  return [...new Set(out)];
}

function resolveHomeSectionKey(sectionType, sectionName, bannerCodes = []) {
  const t = sectionType.toLowerCase();
  const nameIsUrl = /^https?:\/\//i.test(sectionName);
  const nameIsBan = /^ban-?\d+/i.test(sectionName.trim());
  const labelForKey = (!nameIsUrl && !nameIsBan && sectionName.trim()) ? sectionName : (sectionType || bannerCodes[0] || 'section');
  if (t.includes('hero')) return t.includes('video') ? 'hero_video' : 'hero_banner';
  if (t.includes('categor')) return 'categories';
  if (t.includes('lifestyle')) return 'lifestyle';
  if (t.includes('collection') || t === 'collections') return `collections_${slugify(nameIsUrl ? sectionType || 'section' : sectionName || 'section')}`;
  const looksLikeBanner = t.includes('banner') || t.includes('promo') || t.includes('mid') || t.includes('scroll') || t.includes('moringa') || t.includes('honey') || bannerCodes.length > 0;
  if (looksLikeBanner && !t.includes('hero')) {
    const base = slugify(labelForKey).slice(0, 48) || 'promo';
    if (bannerCodes.length === 1) return `banner_${base}_${slugify(bannerCodes[0]).slice(0, 12)}`;
    if (bannerCodes.length > 1) return `banner_${base}_${slugify(bannerCodes[0]).slice(0, 12)}_row`;
    return `banner_${base}`;
  }
  return `${slugify(sectionType || 'section')}_${slugify(labelForKey)}`.replace(/_{2,}/g, '_');
}

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection.db;
  const sectionsCol = db.collection('customer_home_sections');
  const bannersCol = db.collection('customer_banners');

  const wb = XLSX.readFile(FILE);
  const ws = wb.Sheets[wb.SheetNames.find((n) => /home\s*page/i.test(n))];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '' });

  const touchedKeys = [];
  let layoutOrder = 1;
  const upserted = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || [];
    let sectionType = String(r[0] || '').trim();
    let sectionName = String(r[1] || '').trim();
    const requiredDetails = String(r[2] || '').trim();
    const videoLink = String(r[3] || '').trim();

    const tl = sectionType.toLowerCase();
    if (tl === 'section type' || tl === 'homepage') continue;
    if (!sectionType) {
      const rowCodes = extractBannerCodes(requiredDetails, sectionName, '');
      if (sectionName && (rowCodes.length > 0 || videoLink)) sectionType = sectionName;
      else if (rowCodes.length > 0 || videoLink) sectionType = 'Banner';
      else continue;
    }
    if (!sectionName) {
      const early = extractBannerCodes(requiredDetails, '', '');
      if (early.length) sectionName = early.length === 1 ? early[0] : sectionType;
      else if (videoLink) sectionName = sectionType;
      else continue;
    }

    const isHero = tl.includes('hero') && !tl.includes('video');
    const codes = extractBannerCodes(requiredDetails, sectionName, '');
    const bannerIds = [];
    for (const code of codes) {
      const b = await bannersCol.findOne({ bannerId: code });
      if (b) bannerIds.push(b._id);
      else console.log(`  !! banner ${code} not found in DB (row ${i + 1})`);
    }
    if (bannerIds.length && !isHero) {
      await bannersCol.updateMany({ _id: { $in: bannerIds }, slot: { $nin: ['hero'] } }, { $set: { slot: 'mid', isActive: true } });
    }

    const skuRefs = requiredDetails.split(/[,\n\r]+/).map((x) => x.trim()).filter((x) => /^(S\d+|SKU[-_]?\d+)$/i.test(x)).map((x) => x.replace(/^SKU[-_]?/i, 'S'));
    let productIds = [];
    if (skuRefs.length) {
      const prods = await db.collection('customer_products').find({ sku: { $in: skuRefs } }).project({ _id: 1, sku: 1 }).toArray();
      const bySku = new Map(prods.map((p) => [String(p.sku).toUpperCase(), p._id]));
      productIds = skuRefs.map((s) => bySku.get(s.toUpperCase())).filter(Boolean);
    }

    const key = resolveHomeSectionKey(sectionType, sectionName, codes);
    touchedKeys.push(key);
    const order = isHero ? 0 : layoutOrder++;
    const displayTitle = /^https?:\/\//i.test(sectionName) || /^ban-?\d+/i.test(sectionName) ? sectionType : sectionName;
    const payload = {
      sectionKey: key,
      title: displayTitle || sectionType,
      sectionType: sectionType.toLowerCase().replace(/\s+/g, '_'),
      isActive: true,
      videoUrl: videoLink || '',
      bannerIds,
      productIds,
      importedBannerCodes: codes,
      importedSkuCodes: skuRefs,
      rawDetail: requiredDetails || null,
      order,
      updatedAt: new Date(),
    };
    await sectionsCol.updateOne({ sectionKey: key }, { $set: payload, $setOnInsert: { createdAt: new Date() } }, { upsert: true });
    upserted.push({ key, order, banners: bannerIds.length, products: productIds.length, video: Boolean(videoLink) });
  }

  // Same as finalize cleanup: deactivate live banner/collection sections the sheet no longer touches
  const deact = await sectionsCol.updateMany(
    {
      isActive: true,
      sectionKey: { $nin: touchedKeys },
      $or: [
        { sectionKey: { $regex: /^collections_/i } },
        { sectionKey: { $regex: /^banner_/i } },
        { sectionType: { $regex: /collection|hero|banner|deal|product|scroll|promo|moringa|honey/i } },
      ],
    },
    { $set: { isActive: false, updatedAt: new Date() } },
  );

  // Persist definitions (port of syncHomeSectionDefinitionsFromHomeSections)
  const active = await sectionsCol.find({ isActive: true }).sort({ order: 1, createdAt: 1 }).toArray();
  const desired = [];
  let hasCategories = false;
  for (const s of active) {
    const st = String(s.sectionType || '').toLowerCase();
    const key = String(s.sectionKey || '');
    const hasProducts = Array.isArray(s.productIds) && s.productIds.length > 0;
    const hasBanners = (Array.isArray(s.bannerIds) && s.bannerIds.length > 0) || (Array.isArray(s.importedBannerCodes) && s.importedBannerCodes.length > 0);
    const looksBanner = /banner|promo|scroll|moringa|honey|mid|large|small/.test(st) || key.startsWith('banner_');
    let mapped = null;
    if (/hero/.test(st) || /hero/.test(key)) mapped = { key: 'hero_banner', label: 'Featured Offers', type: 'banner_main', bannerIds: s.bannerIds || [] };
    else if (/categor/.test(st) || key === 'categories') { if (hasCategories) continue; hasCategories = true; mapped = { key: 'categories', label: 'Shop by Category', type: 'super_category', bannerIds: [] }; }
    else if ((hasBanners || looksBanner) && !hasProducts) mapped = { key, label: s.title || key, type: 'banner_sub', bannerIds: s.bannerIds || [] };
    else if (hasProducts || /collection|deal|product|seller|arrival/.test(st) || key.startsWith('collections_')) mapped = { key, label: s.title || key, type: null, bannerIds: [] };
    if (!mapped) continue;
    const existing = desired.find((d) => d.key === mapped.key);
    if (existing) {
      if (mapped.bannerIds.length) existing.bannerIds = [...new Map([...existing.bannerIds, ...mapped.bannerIds].map((x) => [String(x), x])).values()];
      continue;
    }
    desired.push({ ...mapped, order: typeof s.order === 'number' ? s.order : desired.length });
  }
  desired.sort((a, b) => (a.key === 'hero_banner' ? -1 : b.key === 'hero_banner' ? 1 : (a.order ?? 0) - (b.order ?? 0)));
  desired.forEach((d, idx) => { d.order = idx; });
  const defsCol = db.collection('customer_home_section_definitions');
  for (const d of desired) {
    await defsCol.updateOne(
      { key: d.key },
      {
        $set: { key: d.key, label: d.label, type: d.type, order: d.order, bannerIds: d.bannerIds, bannerSelectionMode: d.bannerIds.length > 1 ? 'multiple' : 'single', useCarousel: d.type === 'banner_main', updatedAt: new Date() },
        $setOnInsert: { createdAt: new Date(), taglineText: '', categoryIds: [], bannerId: null, collectionId: null },
      },
      { upsert: true },
    );
  }
  await defsCol.deleteMany({ key: { $nin: desired.map((d) => d.key) } });

  await db.collection('customer_home_configs').updateOne(
    { key: 'main' },
    { $inc: { contentRevision: 1 }, $set: { lastMastersheetSyncAt: new Date(), lastMastersheetSyncSource: 'repair-home-from-sheet' } },
    { upsert: true },
  );

  console.log(JSON.stringify({ upserted, deactivated: deact.modifiedCount, definitions: desired.map((d) => ({ key: d.key, type: d.type, banners: d.bannerIds.length })) }, null, 2));
  await mongoose.disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
