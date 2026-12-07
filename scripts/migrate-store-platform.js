// scripts/migrate-store-platform.js
// Gives every brand its real online-store platform and one BrandStoreConnection for the store it really has
// (feat/store-connect: one connection per brand, every platform). Safe to run again: a run only writes, and only
// logs, what is different from what it finds; a second run right after an --apply changes nothing.
//   shopify      the brand is linked through the tdc Shopify app (User.shopifyStoreUrl, a <store>.myshopify.com):
//                a Shopify connection is created (connectMethod "migrated") if the brand has no active connection
//   woocommerce  the brand's WooCommerce keys work (they are moved, sealed, into BrandStoreConnection,
//                the order webhook is added on the store and the plain-text keys are removed from User)
//   none         everything else (keys that don't work are still moved, sealed, with status "error",
//                so the brand can test or reconnect from the portal). An old ShopifyStore install record without a
//                link on the brand is reported ("link again from Shopify Admin"), not turned into a connection.
//   An active connection always wins (it was made by the brand): its platform when connected, "none" otherwise.
//   A brand with an active WooCommerce / custom connection AND a Shopify link is reported as a conflict, untouched.
//
//   node scripts/migrate-store-platform.js                 # dry run (default): prints what would change, writes NOTHING
//   node scripts/migrate-store-platform.js --apply         # writes; every change is logged with a run id
//   node scripts/migrate-store-platform.js --reverse <id>  # puts back what run <id> changed (platform, keys, connections)
//   With Railway's variables (from the server folder):
//   railway run node -r ./scripts/preload-dns.js scripts/migrate-store-platform.js
//
// Needs MONGO_URI. --apply and --reverse with WooCommerce keys also need STORE_CREDENTIALS_KEY, and the
// webhook needs PUBLIC_BASE_URL (defaults to the Railway URL). The dry run only reads (one GET to each
// store that has keys, to see if they work). It never prints a key or secret.
const crypto = require("crypto");
const mongoose = require("mongoose");
const User = require("../models/User");
const ShopifyStore = require("../models/ShopifyStore");
const BrandStoreConnection = require("../models/BrandStoreConnection");
const box = require("../utils/secretBox");
const { normalizeStoreUrl } = require("../utils/safeHttp");
const woo = require("../services/wooStore");

const LOG = "platformmigrationlogs";
const SHOP_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;
const ACTIVE = new Set(["pending", "connected", "error"]);

// the raw stored value (the model would fill in its default)
const rawPlatform = (u) => (u.platform === undefined ? null : u.platform);
const shopOf = (v) => {
  const s = String(v || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/+$/, "");
  return SHOP_RE.test(s) ? s : "";
};
const CONN_SNAPSHOT = ["platform", "status", "storeUrl", "shopDomain", "connectMethod", "connectedAt", "disconnectedAt", "disconnectedBy"];
const snapshot = (c) => Object.fromEntries(CONN_SNAPSHOT.map((k) => [k, c[k] ?? null]));

async function wooKeysWork(storeUrl, key, secret) {
  const n = normalizeStoreUrl(storeUrl);
  if (n.error) return { ok: false, url: "", reason: n.error };
  try {
    await woo.detectWoo(n.url);
    await woo.testKeys(n.url, { key, secret });
    return { ok: true, url: n.url };
  } catch (err) {
    return { ok: false, url: n.url, reason: err.message };
  }
}

// mode: "dry-run" | "apply"; returns { runId, rows, counts }
async function plan({ mode = "dry-run", say = console.log } = {}) {
  const apply = mode === "apply";
  const runId = apply ? `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}` : "dry-run";
  const brands = await User.collection.find({ role: "brand" }).project({ _id: 1, brandName: 1, name: 1, platform: 1, websiteUrl: 1, shopifyStoreUrl: 1, wooConsumerKey: 1, wooConsumerSecret: 1, webhookSecret: 1 }).toArray();
  const installOnly = new Set((await ShopifyStore.find({ status: "active" }).select("brandId").lean()).map((s) => String(s.brandId)));
  const conns = new Map((await BrandStoreConnection.find({}).select("brand platform status storeUrl shopDomain connectMethod connectedAt disconnectedAt disconnectedBy").lean()).map((c) => [String(c.brand), c]));

  const rows = [];
  for (const b of brands) {
    const id = String(b._id);
    const before = rawPlatform(b);
    const conn = conns.get(id) || null;
    const active = conn && ACTIVE.has(conn.status) ? conn : null;
    const shop = shopOf(b.shopifyStoreUrl);
    const hasKeys = !!(b.wooConsumerKey && b.wooConsumerSecret && b.websiteUrl);
    let after = "none";
    let reason = "no working store connection";
    let action = ""; // "link-shopify" | "move-woo"
    let woo_ = null;
    if (active) {
      after = active.status === "connected" ? active.platform || "woocommerce" : "none";
      reason = `active ${active.platform || "woocommerce"} connection (${active.status})`;
      if (shop && active.platform !== "shopify") reason += `; CONFLICT: also linked to Shopify ${shop}, left as is`;
    } else if (shop) {
      after = "shopify";
      reason = "linked through the tdc Shopify app";
      action = "link-shopify";
    } else if (hasKeys) {
      woo_ = await wooKeysWork(b.websiteUrl, b.wooConsumerKey, b.wooConsumerSecret);
      after = woo_.ok ? "woocommerce" : "none";
      reason = woo_.ok ? "WooCommerce keys work" : `WooCommerce keys don't work: ${woo_.reason}`;
      action = "move-woo";
    } else if (installOnly.has(id)) {
      reason = "old Shopify install record only, not linked: link again from Shopify Admin > Apps > tdc";
    }
    // plain keys still on the brand next to a connection: moved off User all the same (sealed in the log)
    const dropKeys = hasKeys && action !== "move-woo";
    const changes = before !== after || !!action || dropKeys;
    rows.push({ id, name: b.brandName || b.name || "", before, after, reason, action, shop, hasKeys, dropKeys, changes, wooUrl: woo_?.url || "", wooOk: !!woo_?.ok, hasWebhookSecret: !!b.webhookSecret });
  }

  const counts = { brands: rows.length, before: {}, after: {}, changed: 0, shopifyLinks: rows.filter((r) => r.action === "link-shopify").length, wooKeys: rows.filter((r) => r.hasKeys).length, wooKeysWorking: rows.filter((r) => r.wooOk).length, conflicts: rows.filter((r) => /CONFLICT/.test(r.reason)).length };
  for (const r of rows) {
    counts.before[r.before ?? "(not set)"] = (counts.before[r.before ?? "(not set)"] || 0) + 1;
    counts.after[r.after] = (counts.after[r.after] || 0) + 1;
    if (r.changes) counts.changed += 1;
  }

  if (apply) {
    if (rows.some((r) => r.changes && r.hasKeys) && !box.hasKey()) throw new Error("STORE_CREDENTIALS_KEY is needed to move WooCommerce keys; nothing was written");
    const log = mongoose.connection.collection(LOG);
    for (const r of rows.filter((x) => x.changes)) {
      const raw = brands.find((b) => String(b._id) === r.id);
      const existing = conns.get(r.id) || null;
      const entry = { runId, brand: raw._id, before: { platform: r.before }, after: { platform: r.after }, movedWooKeys: false, connectionCreated: false, connectionUpdated: false, at: new Date() };
      if (r.hasKeys) entry.before.keys = { key: box.seal(raw.wooConsumerKey), secret: box.seal(raw.wooConsumerSecret), webhookSecret: raw.webhookSecret ? box.seal(raw.webhookSecret) : "" };

      if (r.action === "link-shopify") {
        if (existing) entry.before.connection = snapshot(existing);
        const conn = await BrandStoreConnection.findOneAndUpdate(
          { brand: raw._id },
          { $set: { platform: "shopify", shopDomain: r.shop, storeUrl: `https://${r.shop}`, status: "connected", connectMethod: "migrated", connectedAt: new Date(), disconnectedAt: null, disconnectedBy: "", lastError: "" }, $setOnInsert: { brand: raw._id } },
          { upsert: true, returnDocument: 'after' }
        );
        entry[existing ? "connectionUpdated" : "connectionCreated"] = true;
        entry.connectionId = conn._id;
      } else if (r.action === "move-woo") {
        let connId;
        if (existing) {
          // an old disconnected connection: the keys go into it (sealed), like into a new one
          entry.before.connection = snapshot(existing);
          await BrandStoreConnection.updateOne({ _id: existing._id }, { $set: { platform: "woocommerce", storeUrl: r.wooUrl || String(raw.websiteUrl || ""), shopDomain: "", status: "pending", connectMethod: "migrated", keyEnc: box.seal(raw.wooConsumerKey), secretEnc: box.seal(raw.wooConsumerSecret) } });
          connId = existing._id;
          entry.connectionUpdated = true;
        } else {
          const conn = await BrandStoreConnection.create({
            brand: raw._id,
            platform: "woocommerce",
            storeUrl: r.wooUrl || String(raw.websiteUrl || ""),
            status: "pending",
            connectMethod: "migrated",
            keyEnc: box.seal(raw.wooConsumerKey),
            secretEnc: box.seal(raw.wooConsumerSecret),
          });
          connId = conn._id;
          entry.connectionCreated = true;
        }
        entry.connectionId = connId;
        if (r.wooOk) {
          const done = await woo.finalize(connId); // adds the webhook; sets platform woocommerce or none
          r.after = done.status === "connected" ? "woocommerce" : "none";
          entry.after.platform = r.after;
        } else {
          await BrandStoreConnection.updateOne({ _id: connId }, { $set: { status: "error", lastError: r.reason.replace(/^WooCommerce keys don't work: /, "") } });
        }
      }
      if (r.hasKeys) {
        await User.collection.updateOne({ _id: raw._id }, { $unset: { wooConsumerKey: "", wooConsumerSecret: "", webhookSecret: "" } });
        entry.movedWooKeys = true;
      }
      await User.collection.updateOne({ _id: raw._id }, { $set: { platform: r.after } });
      await log.insertOne(entry);
    }
  }

  say(`${apply ? "APPLIED" : "DRY RUN (nothing written)"}: ${counts.brands} brands, ${counts.changed} to change`);
  say(`  platform before: ${JSON.stringify(counts.before)}`);
  say(`  platform after:  ${JSON.stringify(counts.after)}`);
  say(`  Shopify links to turn into connections: ${counts.shopifyLinks}; conflicts (left as is): ${counts.conflicts}`);
  say(`  WooCommerce keys on record: ${counts.wooKeys}, working: ${counts.wooKeysWorking}`);
  for (const r of rows.filter((x) => x.changes || x.hasKeys || /CONFLICT|install record/.test(x.reason))) say(`  ${r.id}  ${r.name.slice(0, 30).padEnd(30)}  ${String(r.before ?? "(not set)").padEnd(11)} -> ${r.after.padEnd(11)}  ${r.reason}`);
  if (apply) say(`run id: ${runId}  (undo: node scripts/migrate-store-platform.js --reverse ${runId})`);
  return { runId, rows, counts };
}

async function reverse(runId, { say = console.log } = {}) {
  const log = mongoose.connection.collection(LOG);
  const entries = await log.find({ runId, reversedAt: { $exists: false } }).toArray();
  if (!entries.length) throw new Error(`no un-reversed entries for run ${runId}`);
  for (const e of entries) {
    if ((e.connectionCreated || e.connectionUpdated) && e.connectionId) {
      const conn = await BrandStoreConnection.findById(e.connectionId);
      if (conn && conn.platform === "woocommerce" && e.movedWooKeys) {
        try {
          await woo.disconnect(conn); // removes the webhook it added on the store
        } catch {}
      }
      if (e.connectionCreated) await BrandStoreConnection.deleteOne({ _id: e.connectionId });
      else if (e.before.connection) await BrandStoreConnection.updateOne({ _id: e.connectionId }, { $set: { ...e.before.connection, keyEnc: "", secretEnc: "", webhookSecretEnc: "", webhookId: null } });
    }
    const set = {};
    const unset = {};
    if (e.before.platform === null) unset.platform = "";
    else set.platform = e.before.platform;
    if (e.before.keys) {
      set.wooConsumerKey = box.open(e.before.keys.key);
      set.wooConsumerSecret = box.open(e.before.keys.secret);
      if (e.before.keys.webhookSecret) set.webhookSecret = box.open(e.before.keys.webhookSecret);
    }
    await User.collection.updateOne({ _id: e.brand }, { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) });
    await log.updateOne({ _id: e._id }, { $set: { reversedAt: new Date() }, $unset: { "before.keys": "" } });
  }
  say(`REVERSED ${entries.length} brands from ${runId}`);
  return { reversed: entries.length };
}

module.exports = { plan, reverse };

if (require.main === module) {
  (async () => {
    require("dotenv").config();
    const connectDB = require("../config/db");
    const { useServerDns } = require("../config/dns");
    if (typeof useServerDns === "function") useServerDns();
    const args = process.argv.slice(2);
    await connectDB();
    try {
      if (args[0] === "--reverse") {
        if (!args[1]) throw new Error("usage: --reverse <runId>");
        await reverse(args[1]);
      } else {
        await plan({ mode: args.includes("--apply") ? "apply" : "dry-run" });
      }
    } catch (err) {
      console.error("stopped:", err.message);
      process.exitCode = 1;
    } finally {
      await mongoose.disconnect();
    }
  })();
}
