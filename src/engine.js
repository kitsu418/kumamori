const HOUR_MS = 60 * 60 * 1000;

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Pure rule evaluation engine.
 * Evaluates all freshly fetched stores against historical snapshots, blacklist,
 * per-store overrides, and cooldown state.
 */
export function evaluateDiscounts({
  stores,
  rules,
  previousStoresMap = new Map(),
  avgStatsMap = new Map(),
  highStatsMap = new Map(),
  blacklistSet = new Set(),
  overridesMap = new Map(),
  lastNotificationsMap = new Map(),
  nowMs = Date.now(),
}) {
  const candidates = [];
  let skippedBlacklisted = 0;
  let suppressedByCooldown = 0;

  const cooldownMs = Math.max(0, Number(rules.cooldownHours || 0)) * HOUR_MS;
  const reAlertIncreasePct = Math.max(0, Number(rules.reAlertIncreasePct ?? 2.0));

  for (const store of stores) {
    if (blacklistSet.has(store.storeId)) {
      skippedBlacklisted += 1;
      continue;
    }

    if (store.discount <= 0) {
      continue;
    }

    const prev = previousStoresMap.get(store.storeId) || null;
    const avgStats = avgStatsMap.get(store.storeId) || null;
    const highStats = highStatsMap.get(store.storeId) || null;
    const overrideMin = overridesMap.has(store.storeId)
      ? overridesMap.get(store.storeId)
      : null;

    const reasons = [];
    let priority = 0;

    // 0) Per-store custom threshold (/watch)
    if (overrideMin !== null && store.discount >= overrideMin) {
      reasons.push({
        type: "override",
        label: `🎯 Hit watch target ≥ ${overrideMin.toFixed(1)}%`,
      });
      priority += 1000;
    }

    // 1) Sudden jump compared to previous snapshot (only when previously in stock)
    const prevDiscount = prev ? prev.discount : null;
    const deltaFromPrev =
      prevDiscount !== null && prevDiscount > 0
        ? round2(store.discount - prevDiscount)
        : null;

    if (
      rules.jumpFromPrevious?.enabled &&
      deltaFromPrev !== null &&
      store.discount >= Number(rules.jumpFromPrevious.minDiscountPct || 0) &&
      deltaFromPrev >= Number(rules.jumpFromPrevious.minJumpPct || 0)
    ) {
      reasons.push({
        type: "jumpFromPrevious",
        label: `📈 Jumped +${deltaFromPrev.toFixed(2)}% vs previous (${prevDiscount.toFixed(2)}% → ${store.discount.toFixed(2)}%)`,
      });
      priority += 300 + deltaFromPrev * 10;
    }

    // 2) Above N-day moving average
    const aboveAvg = avgStats ? round2(store.discount - avgStats.avg) : null;
    if (
      rules.jumpFromAverage?.enabled &&
      avgStats &&
      avgStats.count >= Number(rules.jumpFromAverage.minSamples || 1) &&
      store.discount >= Number(rules.jumpFromAverage.minDiscountPct || 0) &&
      aboveAvg >= Number(rules.jumpFromAverage.minAboveAvgPct || 0)
    ) {
      reasons.push({
        type: "jumpFromAverage",
        label: `📊 +${aboveAvg.toFixed(2)}% above ${rules.jumpFromAverage.lookbackDays}d avg (avg ${avgStats.avg.toFixed(2)}%)`,
      });
      priority += 250 + aboveAvg * 10;
    }

    // 3) New N-day high
    const beatHighBy = highStats ? round2(store.discount - highStats.max) : null;
    if (
      rules.newHigh?.enabled &&
      highStats &&
      highStats.count >= Number(rules.newHigh.minSamples || 1) &&
      store.discount >= Number(rules.newHigh.minDiscountPct || 0) &&
      beatHighBy >= Number(rules.newHigh.minBeatByPct || 0)
    ) {
      reasons.push({
        type: "newHigh",
        label: `🏆 New ${rules.newHigh.lookbackDays}d high (prev max ${highStats.max.toFixed(2)}%)`,
      });
      priority += 400 + beatHighBy * 10;
    }

    // 4) Fixed global threshold
    if (
      rules.fixedThreshold?.enabled &&
      store.discount >= Number(rules.fixedThreshold.minDiscountPct || 0)
    ) {
      reasons.push({
        type: "fixedThreshold",
        label: `🔥 Hit fixed threshold ≥ ${Number(rules.fixedThreshold.minDiscountPct).toFixed(1)}%`,
      });
      priority += 100 + store.discount;
    }

    if (reasons.length === 0) {
      continue;
    }

    // Cooldown & smart re-alert check
    const lastNotif = lastNotificationsMap.get(store.storeId);
    if (lastNotif && cooldownMs > 0 && nowMs - lastNotif.notifiedAt < cooldownMs) {
      const increasedEnough =
        round2(store.discount - lastNotif.discount) >= reAlertIncreasePct;
      if (!increasedEnough) {
        suppressedByCooldown += 1;
        continue;
      }
      reasons.push({
        type: "reAlert",
        label: `⚡ Up another +${round2(store.discount - lastNotif.discount).toFixed(2)}% since last alert`,
      });
    }

    candidates.push({
      store,
      prevDiscount,
      deltaFromPrev,
      avgStats,
      highStats,
      overrideMin,
      reasons,
      reasonSummary: reasons.map((r) => r.label).join(" | "),
      priority: priority + store.discount,
    });
  }

  candidates.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    return b.store.discount - a.store.discount;
  });

  const maxAlerts = Math.max(1, Number(rules.maxAlertsPerRun || 25));
  const alerts = candidates.slice(0, maxAlerts);
  const truncatedCount = Math.max(0, candidates.length - alerts.length);

  return {
    alerts,
    totalMatched: candidates.length,
    truncatedCount,
    suppressedByCooldown,
    skippedBlacklisted,
  };
}

export function formatRulesSummary(rules) {
  const lines = [
    `• **First-run baseline only**: ${rules.skipFirstRunNotify ? "ON" : "OFF"}`,
    `• **Jump vs previous**: ${
      rules.jumpFromPrevious.enabled
        ? `ON (jump ≥ +${rules.jumpFromPrevious.minJumpPct}%, discount ≥ ${rules.jumpFromPrevious.minDiscountPct}%)`
        : "OFF"
    }`,
    `• **Above moving avg**: ${
      rules.jumpFromAverage.enabled
        ? `ON (≥ +${rules.jumpFromAverage.minAboveAvgPct}% above ${rules.jumpFromAverage.lookbackDays}d avg, min ${rules.jumpFromAverage.minSamples} samples, discount ≥ ${rules.jumpFromAverage.minDiscountPct}%)`
        : "OFF"
    }`,
    `• **New N-day high**: ${
      rules.newHigh.enabled
        ? `ON (beats ${rules.newHigh.lookbackDays}d max by ≥ +${rules.newHigh.minBeatByPct}%, min ${rules.newHigh.minSamples} samples, discount ≥ ${rules.newHigh.minDiscountPct}%)`
        : "OFF"
    }`,
    `• **Fixed global threshold**: ${
      rules.fixedThreshold.enabled
        ? `ON (discount ≥ ${rules.fixedThreshold.minDiscountPct}%)`
        : `OFF (configured at ${rules.fixedThreshold.minDiscountPct}%)`
    }`,
    `• **Cooldown & cap**: ${rules.cooldownHours}h cooldown (re-alerts if up another ≥ +${rules.reAlertIncreasePct}%), max ${rules.maxAlertsPerRun} alerts/run`,
  ];
  return lines.join("\n");
}
