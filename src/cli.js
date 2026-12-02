#!/usr/bin/env node
import { loadConfig } from "./config.js";
import { MonitorDB } from "./db.js";
import { formatRulesSummary } from "./engine.js";
import { runMonitorCycle } from "./monitor.js";

const config = loadConfig();
const db = new MonitorDB(config.dbPath);

function printHelp() {
  console.log(`
CardBear Gift Card Monitor CLI

Usage:
  node src/cli.js fetch [--dry-run] [--force]     Fetch CardBear discounts once and print matching alerts
  node src/cli.js top [limit=15] [--all]          Show top discounted stores (--all includes blacklisted)
  node src/cli.js card <query>                    Look up a single store's discount and history
  node src/cli.js blacklist list                  List blacklisted stores
  node src/cli.js blacklist add <query> [reason]  Add a store to the blacklist
  node src/cli.js blacklist remove <query>        Remove a store from the blacklist
  node src/cli.js watch list                      List custom per-store watch targets
  node src/cli.js watch set <query> <threshold>   Set a custom target discount for a store
  node src/cli.js watch remove <query>            Remove a custom watch target
  node src/cli.js rules                           Show active notification rules
  node src/cli.js stats                           Show database and run statistics
`);
}

function resolveStore(query) {
  const matches = db.findStores(query, 5);
  if (matches.length === 0) return null;
  const exact = matches.find(
    (s) => s.storeId === query || s.storeName.toLowerCase() === query.toLowerCase()
  );
  return exact || matches[0];
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    printHelp();
    return;
  }

  if (cmd === "fetch") {
    const dryRun = args.includes("--dry-run");
    const forceNotify = args.includes("--force");
    const result = await runMonitorCycle({ db, config, dryRun, forceNotify });
    console.log(
      `Fetched ${result.totalStores} stores (${result.activeStores} active)${dryRun ? " [dry-run]" : ""}.`
    );
    if (result.isBaselineRun) {
      console.log("Baseline run recorded (first run skips notifications).");
    } else {
      console.log(
        `Matched: ${result.totalMatched}, Alerts: ${result.alerts.length}, Cooldown suppressed: ${result.suppressedByCooldown}, Blacklisted skipped: ${result.skippedBlacklisted}`
      );
      for (const a of result.alerts) {
        console.log(
          `  - ${a.store.storeName} (#${a.store.storeId}): ${a.store.discount.toFixed(2)}% [${a.store.reseller}] | ${a.reasonSummary}`
        );
      }
    }
    return;
  }

  if (cmd === "top") {
    const includeBlacklisted = args.includes("--all");
    const limitArg = args.slice(1).find((a) => !a.startsWith("-"));
    const limit = limitArg ? Number.parseInt(limitArg, 10) : 15;
    const stores = db.getTopStores({
      limit: Number.isFinite(limit) && limit > 0 ? limit : 15,
      includeBlacklisted,
    });
    if (stores.length === 0) {
      console.log("No store data yet. Run `node src/cli.js fetch` first.");
      return;
    }
    for (let i = 0; i < stores.length; i += 1) {
      const s = stores[i];
      const tag = s.blacklisted ? " [BLACKLISTED]" : "";
      console.log(
        `${String(i + 1).padStart(2, " ")}. ${s.discount.toFixed(2).padStart(6, " ")}% | ${s.storeName} (#${s.storeId}) [${s.reseller}]${tag}`
      );
    }
    return;
  }

  if (cmd === "card") {
    const query = args.slice(1).join(" ").trim();
    if (!query) {
      console.error("Usage: node src/cli.js card <name-or-id>");
      process.exitCode = 1;
      return;
    }
    const store = resolveStore(query);
    if (!store) {
      console.log(`Store not found: ${query}`);
      return;
    }
    const summary = db.getStoreHistorySummary(store.storeId);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  if (cmd === "blacklist") {
    const sub = args[1] || "list";
    if (sub === "list") {
      const list = db.listBlacklist();
      if (list.length === 0) {
        console.log("Blacklist is empty.");
        return;
      }
      for (const b of list) {
        console.log(
          `- ${b.storeName} (#${b.storeId}) | current=${b.latestDiscount.toFixed(2)}% | by=${b.addedBy}${b.reason ? ` | ${b.reason}` : ""}`
        );
      }
      return;
    }
    if (sub === "add") {
      const query = args[2];
      const reason = args.slice(3).join(" ");
      if (!query) {
        console.error("Usage: node src/cli.js blacklist add <name-or-id> [reason]");
        process.exitCode = 1;
        return;
      }
      const store = resolveStore(query);
      if (!store) {
        console.error(`Store not found: ${query}`);
        process.exitCode = 1;
        return;
      }
      db.addToBlacklist({
        storeId: store.storeId,
        storeName: store.storeName,
        addedBy: "cli",
        reason,
      });
      console.log(`Added to blacklist: ${store.storeName} (#${store.storeId})`);
      return;
    }
    if (sub === "remove") {
      const query = args.slice(2).join(" ");
      if (!query) {
        console.error("Usage: node src/cli.js blacklist remove <name-or-id>");
        process.exitCode = 1;
        return;
      }
      const bl = db.listBlacklist();
      const target =
        bl.find((b) => b.storeId === query) ||
        bl.find((b) => b.storeName.toLowerCase() === query.toLowerCase()) ||
        bl.find((b) => b.storeName.toLowerCase().includes(query.toLowerCase()));
      if (!target) {
        console.error(`Not in blacklist: ${query}`);
        process.exitCode = 1;
        return;
      }
      db.removeFromBlacklist(target.storeId);
      console.log(`Removed from blacklist: ${target.storeName} (#${target.storeId})`);
      return;
    }
  }

  if (cmd === "watch") {
    const sub = args[1] || "list";
    if (sub === "list") {
      const list = db.listStoreOverrides();
      if (list.length === 0) {
        console.log("No per-store watch thresholds configured.");
        return;
      }
      for (const o of list) {
        console.log(
          `- ${o.storeName} (#${o.storeId}) | target >= ${o.minDiscount}% | current=${o.latestDiscount.toFixed(2)}%`
        );
      }
      return;
    }
    if (sub === "set") {
      const query = args[2];
      const threshold = Number.parseFloat(args[3]);
      if (!query || !Number.isFinite(threshold)) {
        console.error("Usage: node src/cli.js watch set <name-or-id> <threshold>");
        process.exitCode = 1;
        return;
      }
      const store = resolveStore(query);
      if (!store) {
        console.error(`Store not found: ${query}`);
        process.exitCode = 1;
        return;
      }
      db.setStoreOverride(store.storeId, threshold);
      console.log(`Watch set: ${store.storeName} (#${store.storeId}) >= ${threshold}%`);
      return;
    }
    if (sub === "remove") {
      const query = args.slice(2).join(" ");
      const list = db.listStoreOverrides();
      const target =
        list.find((o) => o.storeId === query) ||
        list.find((o) => o.storeName.toLowerCase().includes(query.toLowerCase()));
      if (!target) {
        console.error(`Watch entry not found: ${query}`);
        process.exitCode = 1;
        return;
      }
      db.removeStoreOverride(target.storeId);
      console.log(`Watch removed: ${target.storeName} (#${target.storeId})`);
      return;
    }
  }

  if (cmd === "rules") {
    const rules = db.getRules(config.defaultRules);
    console.log(formatRulesSummary(rules));
    return;
  }

  if (cmd === "stats") {
    console.log(JSON.stringify(db.getSystemStats(), null, 2));
    return;
  }

  printHelp();
}

try {
  await main();
} finally {
  db.close();
}
