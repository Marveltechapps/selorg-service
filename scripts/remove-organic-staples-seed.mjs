/**
 * Removes the Playwright automation "Organic Staples" seed from customer catalog.
 *
 * Usage (from selorg-service):
 *   node scripts/remove-organic-staples-seed.mjs
 */
import mongoose from "mongoose";
import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dns from "node:dns";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(__dirname, "..", ".env") });

dns.setServers(["8.8.8.8", "1.1.1.1", "8.8.4.4"]);
dns.setDefaultResultOrder?.("ipv4first");

const MONGO_URI = process.env.MONGO_URI;
if (!MONGO_URI) throw new Error("MONGO_URI is not set in selorg-service/.env");

const CAT_SLUG = "organic-staples";
const SUB_SLUG = "fresh-dairy";
const PRODUCT_SKU = "AUTO-MILK-1L";

async function connectMongo(uri) {
  try {
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 20000 });
    return;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!uri.startsWith("mongodb+srv://") || !/querySrv|ECONNREFUSED|ENOTFOUND/i.test(msg)) {
      throw err;
    }
    const { Resolver } = await import("node:dns/promises");
    const resolver = new Resolver();
    resolver.setServers(["8.8.8.8", "1.1.1.1"]);
    const m = uri.match(/^mongodb\+srv:\/\/([^@]+)@([^/?]+)(\/[^?]*)?(\?.*)?$/);
    if (!m) throw err;
    const [, auth, host, dbPath = "/", query = ""] = m;
    const records = await resolver.resolveSrv(`_mongodb._tcp.${host}`);
    const hosts = records.map((r) => `${r.name}:${r.port}`).join(",");
    const params = new URLSearchParams(query.startsWith("?") ? query.slice(1) : query);
    if (!params.has("ssl")) params.set("ssl", "true");
    if (!params.has("authSource")) params.set("authSource", "admin");
    if (!params.has("retryWrites")) params.set("retryWrites", "true");
    const direct = `mongodb://${auth}@${hosts}${dbPath || "/"}?${params.toString()}`;
    console.warn("remove-seed: mongodb+srv SRV failed; retrying with direct hosts");
    await mongoose.connect(direct, { serverSelectionTimeoutMS: 20000 });
  }
}

await connectMongo(MONGO_URI);
const db = mongoose.connection.db;

const categories = db.collection("customer_categories");
const products = db.collection("customer_products");
const inventory = db.collection("store_inventory");

const catDoc = await categories.findOne({ slug: CAT_SLUG });
const subDoc = await categories.findOne({ slug: SUB_SLUG });
const productDoc = await products.findOne({ sku: PRODUCT_SKU });

const productIds = [];
if (productDoc?._id) productIds.push(productDoc._id);

if (catDoc?._id) {
  const linked = await products.find({ categoryId: catDoc._id }).project({ _id: 1 }).toArray();
  for (const p of linked) productIds.push(p._id);
}
if (subDoc?._id) {
  const linked = await products.find({ subcategoryId: subDoc._id }).project({ _id: 1 }).toArray();
  for (const p of linked) productIds.push(p._id);
}

const uniqueProductIds = [...new Map(productIds.map((id) => [String(id), id])).values()];

let invDeleted = 0;
if (uniqueProductIds.length) {
  const invResult = await inventory.deleteMany({ productId: { $in: uniqueProductIds } });
  invDeleted = invResult.deletedCount || 0;
  const prodResult = await products.deleteMany({ _id: { $in: uniqueProductIds } });
  console.log("products deleted:", prodResult.deletedCount || 0);
} else {
  console.log("products deleted: 0");
}
console.log("inventory deleted:", invDeleted);

if (subDoc?._id) {
  const subResult = await categories.deleteOne({ _id: subDoc._id });
  console.log("subcategory deleted:", subResult.deletedCount || 0, SUB_SLUG);
} else {
  console.log("subcategory deleted: 0", SUB_SLUG);
}

if (catDoc?._id) {
  const catResult = await categories.deleteOne({ _id: catDoc._id });
  console.log("category deleted:", catResult.deletedCount || 0, CAT_SLUG);
} else {
  console.log("category deleted: 0", CAT_SLUG);
}

await mongoose.disconnect();
console.log("remove-organic-staples-seed: OK");
