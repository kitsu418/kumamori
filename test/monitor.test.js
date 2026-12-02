import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_RULES, mergeRules } from "../src/config.js";
import { normalizeDiscounts, parseDiscount } from "../src/fetcher.js";
import { MonitorDB } from "../src/db.js";
import { evaluateDiscounts } from "../src/engine.js";
import { runMonitorCycle } from "../src/monitor.js";
import { buildAlertMessages, buildTopMessage } from "../src/discord/formatters.js";

test("parseDiscount and normalizeDiscounts handle edge cases and deduplication", () => {
  assert.equal(parseDiscount("15.50"), 15.5);
  assert.equal(parseDiscount("12.345%"), 12.35);
  assert.equal(parseDiscount("0.00"), 0);
  assert.equal(parseDiscount(""), 0);
  assert.equal(parseDiscount(null), 0);

  const normalized = normalizeDiscounts({
    discounts: [
      {
        id: "15",
        storeName: "Macy's",
        url: "https://www.cardbear.com/gift-card-discount/15/macys",
        highestDiscount: "12.00",
        highestDiscountReseller: "cardcash",
      },
      {
        id: "15",
        storeName: "Macy's",
        url: "https://www.cardbear.com/gift-card-discount/15/macys",
        highestDiscount: "15.00",
        highestDiscountReseller: "google",
      },
      {
        id: "111",
        storeName: "Amazon",
        url: "https://www.cardbear.com/gift-card-discount/111/amazon",
        highestDiscount: "2.00",
        highestDiscountReseller: "cardcenter",
      },
    ],
  });

  assert.equal(normalized.length, 2);
  const macys = normalized.find((s) => s.storeId === "15");
  assert.equal(macys.discount, 15);
  assert.equal(macys.reseller, "google");
});

test("evaluateDiscounts handles blacklist, all trigger rules, overrides, and cooldown", () => {
  const now = 1_700_000_000_000;
  const rules = mergeRules(DEFAULT_RULES, {
    fixedThreshold: { enabled: true, minDiscountPct: 30 },
    cooldownHours: 12,
    reAlertIncreasePct: 2.0,
  });

  const stores = [
    // Blacklisted store with 50% -> must be skipped
    { storeId: "1", storeName: "Boston Market", url: "https://cb/1", discount: 50, reseller: "carddepot" },
    // Jump from previous: 10% -> 14% (+4pp)
    { storeId: "2", storeName: "Best Buy", url: "https://cb/2", discount: 14, reseller: "cardcookie" },
    // New 30d high + above 7d avg: 12% vs avg 8%, max 11%
    { storeId: "3", storeName: "Target", url: "https://cb/3", discount: 12, reseller: "raise" },
    // Per-store watch override: Amazon >= 4%
    { storeId: "4", storeName: "Amazon", url: "https://cb/4", discount: 4.5, reseller: "cardcenter" },
    // Fixed threshold >= 30%, but recently notified at 31% (only +0.5% increase) -> suppressed by cooldown
    { storeId: "5", storeName: "Cold Stone", url: "https://cb/5", discount: 31.5, reseller: "cardcash" },
    // Fixed threshold >= 30%, notified at 30% 2 hours ago, now jumped to 33% (+3pp >= 2pp) -> re-alert!
    { storeId: "6", storeName: "Smashburger", url: "https://cb/6", discount: 33, reseller: "cardcash" },
    // Stable normal store -> no alert
    { storeId: "7", storeName: "Walmart", url: "https://cb/7", discount: 5, reseller: "raise" },
  ];

  const previousStoresMap = new Map([
    ["2", { storeId: "2", discount: 10 }],
    ["3", { storeId: "3", discount: 11 }],
    ["4", { storeId: "4", discount: 3.5 }],
    ["5", { storeId: "5", discount: 31 }],
    ["6", { storeId: "6", discount: 30 }],
    ["7", { storeId: "7", discount: 5 }],
  ]);

  const avgStatsMap = new Map([
    ["3", { count: 20, avg: 8.0, max: 11.0, min: 6.0 }],
    ["7", { count: 20, avg: 5.0, max: 5.5, min: 4.5 }],
  ]);

  const highStatsMap = new Map([
    ["3", { count: 30, avg: 8.0, max: 11.0, min: 6.0 }],
  ]);

  const blacklistSet = new Set(["1"]);
  const overridesMap = new Map([["4", 4.0]]);
  const lastNotificationsMap = new Map([
    ["5", { discount: 31.0, notifiedAt: now - 2 * 3600_000 }],
    ["6", { discount: 30.0, notifiedAt: now - 2 * 3600_000 }],
  ]);

  const result = evaluateDiscounts({
    stores,
    rules,
    previousStoresMap,
    avgStatsMap,
    highStatsMap,
    blacklistSet,
    overridesMap,
    lastNotificationsMap,
    nowMs: now,
  });

  assert.equal(result.skippedBlacklisted, 1);
  assert.equal(result.suppressedByCooldown, 1);

  const alertedIds = result.alerts.map((a) => a.store.storeId);
  assert.deepEqual(new Set(alertedIds), new Set(["2", "3", "4", "6"]));
  // Override (Amazon) should be top priority
  assert.equal(result.alerts[0].store.storeId, "4");

  const targetAlert = result.alerts.find((a) => a.store.storeId === "3");
  assert.ok(targetAlert.reasons.some((r) => r.type === "jumpFromAverage"));
  assert.ok(targetAlert.reasons.some((r) => r.type === "newHigh"));

  const smashAlert = result.alerts.find((a) => a.store.storeId === "6");
  assert.ok(smashAlert.reasons.some((r) => r.type === "reAlert"));
});

test("MonitorDB and runMonitorCycle end-to-end lifecycle", async () => {
  const db = new MonitorDB(":memory:");
  const config = {
    cardbearApiUrl: "https://example.test/api/json.php",
    requestTimeoutMs: 5000,
    retentionDays: 180,
    defaultRules: DEFAULT_RULES,
  };

  let payloadStores = [
    { id: "12", storeName: "Best Buy", url: "https://cb/12", highestDiscount: "10.00", highestDiscountReseller: "cardcookie" },
    { id: "15", storeName: "Macy's", url: "https://cb/15", highestDiscount: "15.00", highestDiscountReseller: "google" },
  ];

  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ discounts: payloadStores }),
  });

  // Run 1: baseline run, skip notifications
  const run1 = await runMonitorCycle({ db, config, fetchImpl: mockFetch });
  assert.equal(run1.isBaselineRun, true);
  assert.equal(run1.alerts.length, 0);
  assert.equal(run1.totalStores, 2);

  // Run 2: Best Buy jumps +4% (10 -> 14)
  payloadStores = [
    { id: "12", storeName: "Best Buy", url: "https://cb/12", highestDiscount: "14.00", highestDiscountReseller: "cardcookie" },
    { id: "15", storeName: "Macy's", url: "https://cb/15", highestDiscount: "15.00", highestDiscountReseller: "google" },
  ];
  const run2 = await runMonitorCycle({ db, config, fetchImpl: mockFetch });
  assert.equal(run2.isBaselineRun, false);
  assert.equal(run2.alerts.length, 1);
  assert.equal(run2.alerts[0].store.storeId, "12");

  // Format Discord alert payload
  const discordMsgs = buildAlertMessages({
    alerts: run2.alerts,
    truncatedCount: run2.truncatedCount,
    fetchedAt: run2.fetchedAt,
  });
  assert.equal(discordMsgs.length, 1);
  assert.equal(discordMsgs[0].embeds.length, 1);
  assert.equal(discordMsgs[0].components.length, 1);

  // Record notification, then add Macy's to blacklist and verify
  db.recordNotifications(run2.alerts);
  db.addToBlacklist({ storeId: "15", storeName: "Macy's", addedBy: "tester" });
  assert.equal(db.isBlacklisted("15"), true);

  // Run 3: Macy's jumps +10%, but is blacklisted -> 0 alerts
  payloadStores = [
    { id: "12", storeName: "Best Buy", url: "https://cb/12", highestDiscount: "14.00", highestDiscountReseller: "cardcookie" },
    { id: "15", storeName: "Macy's", url: "https://cb/15", highestDiscount: "25.00", highestDiscountReseller: "google" },
  ];
  const run3 = await runMonitorCycle({ db, config, fetchImpl: mockFetch });
  assert.equal(run3.alerts.length, 0);
  assert.equal(run3.skippedBlacklisted, 1);

  // Verify top list excludes blacklisted by default
  const top = db.getTopStores({ limit: 10, includeBlacklisted: false });
  assert.equal(top.length, 1);
  assert.equal(top[0].storeId, "12");
  const topMsg = buildTopMessage({ stores: top, minDiscount: 0.01, includeBlacklisted: false });
  assert.equal(topMsg.embeds.length, 1);
  assert.equal(topMsg.components.length, 1);

  db.close();
});
