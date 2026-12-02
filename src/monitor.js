import { fetchCardBearDiscounts } from "./fetcher.js";
import { evaluateDiscounts } from "./engine.js";

let isRunning = false;

export async function runMonitorCycle({
  db,
  config,
  forceNotify = false,
  dryRun = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (isRunning) {
    return { skipped: true, reason: "A fetch cycle is already in progress" };
  }

  isRunning = true;
  const startedAt = Date.now();
  const runId = dryRun ? -1 : db.startRun(startedAt);

  try {
    const { fetchedAt, stores } = await fetchCardBearDiscounts({
      apiUrl: config.cardbearApiUrl,
      timeoutMs: config.requestTimeoutMs,
      fetchImpl,
    });

    const rules = db.getRules(config.defaultRules);
    const completedRunsBefore = db.getCompletedRunCount();
    const activeStores = stores.filter((s) => s.discount > 0).length;

    // Read historical context BEFORE saving current snapshots
    const previousStoresMap = db.getPreviousStoresMap();
    const avgDays = Number(rules.jumpFromAverage?.lookbackDays || 7);
    const highDays = Number(rules.newHigh?.lookbackDays || 30);

    const avgStatsMap = db.getHistoricalStatsMap(avgDays, fetchedAt);
    const highStatsMap =
      highDays === avgDays
        ? avgStatsMap
        : db.getHistoricalStatsMap(highDays, fetchedAt);

    const blacklistSet = db.getBlacklistSet();
    const overridesMap = db.getOverridesMap();
    const lastNotificationsMap = db.getLastNotificationsMap();

    if (!dryRun) {
      db.saveRunSnapshots(runId, stores, fetchedAt);
    }

    const isBaselineRun =
      completedRunsBefore === 0 && Boolean(rules.skipFirstRunNotify) && !forceNotify;

    let evaluation;
    if (isBaselineRun) {
      evaluation = {
        alerts: [],
        totalMatched: 0,
        truncatedCount: 0,
        suppressedByCooldown: 0,
        skippedBlacklisted: 0,
      };
    } else {
      evaluation = evaluateDiscounts({
        stores,
        rules,
        previousStoresMap,
        avgStatsMap,
        highStatsMap,
        blacklistSet,
        overridesMap,
        lastNotificationsMap,
        nowMs: fetchedAt,
      });
    }

    if (!dryRun) {
      db.finishRun(runId, {
        totalStores: stores.length,
        activeStores,
        notifiedCount: evaluation.alerts.length,
        finishedAt: Date.now(),
      });

      // Prune very old snapshots occasionally (every 24 runs)
      if ((completedRunsBefore + 1) % 24 === 0) {
        db.pruneOldSnapshots(config.retentionDays, fetchedAt);
      }
    }

    return {
      skipped: false,
      dryRun,
      runId,
      fetchedAt,
      totalStores: stores.length,
      activeStores,
      isBaselineRun,
      rules,
      ...evaluation,
    };
  } catch (err) {
    if (!dryRun && runId > 0) {
      db.failRun(runId, err);
    }
    throw err;
  } finally {
    isRunning = false;
  }
}
