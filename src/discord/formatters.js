import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } from "discord.js";
import { formatRulesSummary } from "../engine.js";

function truncate(str, maxLen) {
  if (!str) return "";
  return str.length <= maxLen ? str : `${str.slice(0, maxLen - 1)}…`;
}

function fmtPct(val) {
  if (val === null || val === undefined || !Number.isFinite(val)) return "—";
  return `${Number(val).toFixed(2)}%`;
}

function unixSec(ms) {
  return Math.floor(ms / 1000);
}

export function buildBlacklistButton(storeId, storeName, isBlacklisted = false) {
  const shortName = truncate(storeName, 24);
  if (isBlacklisted) {
    return new ButtonBuilder()
      .setCustomId(`bl_undo:${storeId}`)
      .setLabel(`↩️ Unblock ${shortName}`)
      .setStyle(ButtonStyle.Secondary);
  }
  return new ButtonBuilder()
    .setCustomId(`bl_add:${storeId}`)
    .setLabel(`🚫 Blacklist ${shortName}`)
    .setStyle(ButtonStyle.Danger);
}

export function chunkButtonsToRows(buttons) {
  const rows = [];
  for (let i = 0; i < buttons.length; i += 5) {
    rows.push(new ActionRowBuilder().addComponents(buttons.slice(i, i + 5)));
  }
  return rows.slice(0, 5); // Discord allows max 5 action rows per message
}

/**
 * Group alerts into Discord message payloads (up to 5 embeds + 1 row of 5 blacklist buttons each).
 */
export function buildAlertMessages({ alerts, truncatedCount = 0, fetchedAt }) {
  const messages = [];
  const batchSize = 5;

  for (let i = 0; i < alerts.length; i += batchSize) {
    const batch = alerts.slice(i, i + batchSize);
    const embeds = batch.map((alert) => {
      const { store, prevDiscount, avgStats, highStats, reasons } = alert;
      const color = reasons.some((r) => r.type === "override" || r.type === "newHigh")
        ? 0x10b981
        : 0x3b82f6;

      const historyParts = [];
      if (prevDiscount !== null) {
        historyParts.push(`Prev: **${fmtPct(prevDiscount)}**`);
      }
      if (avgStats) {
        historyParts.push(`Avg: **${fmtPct(avgStats.avg)}** (${avgStats.count} samples)`);
      }
      if (highStats) {
        historyParts.push(`High: **${fmtPct(highStats.max)}**`);
      }

      const embed = new EmbedBuilder()
        .setTitle(`${store.storeName}  —  ${fmtPct(store.discount)} off`)
        .setURL(store.url)
        .setColor(color)
        .setDescription(reasons.map((r) => r.label).join("\n"))
        .addFields(
          {
            name: "Best Reseller",
            value: store.reseller ? `\`${store.reseller}\`` : "Unknown",
            inline: true,
          },
          {
            name: "Store ID",
            value: `\`${store.storeId}\``,
            inline: true,
          }
        );

      if (historyParts.length > 0) {
        embed.addFields({
          name: "History Reference",
          value: historyParts.join(" · "),
          inline: false,
        });
      }

      return embed;
    });

    const buttons = batch.map((a) =>
      buildBlacklistButton(a.store.storeId, a.store.storeName, false)
    );
    const components = chunkButtonsToRows(buttons);

    const isFirst = i === 0;
    const isLast = i + batchSize >= alerts.length;
    let content = isFirst
      ? `🔔 **CardBear Deal Alert** (${alerts.length + truncatedCount} matched, fetched at <t:${unixSec(fetchedAt)}:T>)`
      : undefined;

    if (isLast && truncatedCount > 0) {
      const extraNote = `\n_${truncatedCount} more store(s) matched but were truncated by the per-run limit. Use \`/top\` or adjust \`/rules\`._`;
      content = content ? `${content}${extraNote}` : extraNote.trim();
    }

    messages.push({ content, embeds, components });
  }

  return messages;
}

export function buildBaselineEmbed({ totalStores, activeStores, fetchedAt, rules }) {
  return new EmbedBuilder()
    .setTitle("✅ CardBear Monitor Baseline Initialized")
    .setColor(0x2563eb)
    .setDescription(
      [
        `Initial fetch completed: **${totalStores}** stores recorded (**${activeStores}** currently discounted).`,
        "Baseline run skips notifications to avoid spam. Alerts will be evaluated starting from the next hourly fetch.",
        "",
        "💡 Tip: Run `/top` now to browse top discounts and blacklist unwanted stores with one click, or run `/rules view` to inspect/tune thresholds.",
      ].join("\n")
    )
    .addFields({
      name: "Active Rules",
      value: formatRulesSummary(rules),
    })
    .setTimestamp(fetchedAt);
}

export function buildStatusEmbed({ stats, rules, nextRunAt, intervalMinutes }) {
  const lastRunText = stats.lastRun
    ? `${stats.lastRun.status === "ok" ? "✅ OK" : "❌ Error"} · <t:${unixSec(stats.lastRun.startedAt)}:R> (${stats.lastRun.totalStores} stores / ${stats.lastRun.activeStores} active / ${stats.lastRun.notifiedCount} alerted)`
    : "Never fetched";

  const historyText = stats.firstSnapshotAt
    ? `Since <t:${unixSec(stats.firstSnapshotAt)}:d> · **${stats.completedRuns}** runs / **${stats.snapshotCount.toLocaleString()}** snapshots`
    : "No snapshots yet";

  return new EmbedBuilder()
    .setTitle("📊 CardBear Monitor Status")
    .setColor(0x0ea5e9)
    .addFields(
      { name: "Last Fetch", value: lastRunText, inline: false },
      {
        name: "Next Scheduled Fetch",
        value: nextRunAt
          ? `<t:${unixSec(nextRunAt)}:T> (<t:${unixSec(nextRunAt)}:R>, every ${intervalMinutes} min)`
          : `Every ${intervalMinutes} min`,
        inline: false,
      },
      {
        name: "Stores",
        value: `Total **${stats.totalStores}** · Active **${stats.activeStores}** · Blacklisted **${stats.blacklistCount}** · Watched **${stats.overridesCount}**`,
        inline: false,
      },
      { name: "History", value: historyText, inline: false },
      { name: "Trigger Rules", value: formatRulesSummary(rules), inline: false }
    )
    .setTimestamp();
}

export function buildTopMessage({ stores, minDiscount, includeBlacklisted }) {
  if (stores.length === 0) {
    return {
      content: "No matching gift card data found (run `/check` first if just started).",
    };
  }

  const lines = stores.map((s, idx) => {
    const tag = s.blacklisted ? " `[Blacklisted]`" : "";
    const reseller = s.reseller ? ` (${s.reseller})` : "";
    return `**${idx + 1}.** [${s.storeName}](${s.url}) — **${fmtPct(s.discount)}**${reseller} \`#${s.storeId}\`${tag}`;
  });

  const embed = new EmbedBuilder()
    .setTitle(`🏷️ CardBear Top ${stores.length} Discounts`)
    .setColor(0x10b981)
    .setDescription(lines.join("\n"))
    .setFooter({
      text: `Filter: ≥${minDiscount}% · ${includeBlacklisted ? "Includes blacklisted" : "Excludes blacklisted"} · Click a button below to blacklist`,
    })
    .setTimestamp();

  const buttons = stores.map((s) =>
    buildBlacklistButton(s.storeId, s.storeName, s.blacklisted)
  );
  const components = chunkButtonsToRows(buttons);

  return { embeds: [embed], components };
}

export function buildCardDetailMessage(summary) {
  const { store, blacklisted, overrideMinDiscount, stats7d, stats30d } = summary;
  const deltaStr =
    store.previousDiscount !== null && store.previousDiscount > 0
      ? (() => {
          const d = Math.round((store.discount - store.previousDiscount) * 100) / 100;
          const sign = d > 0 ? "+" : "";
          return `${fmtPct(store.previousDiscount)} (${sign}${d.toFixed(2)}%)`;
        })()
      : fmtPct(store.previousDiscount);

  const embed = new EmbedBuilder()
    .setTitle(`${store.storeName}  (#${store.storeId})`)
    .setURL(store.url)
    .setColor(blacklisted ? 0x64748b : 0x10b981)
    .addFields(
      { name: "Current Best Discount", value: `**${fmtPct(store.discount)}**`, inline: true },
      { name: "Best Reseller", value: store.reseller ? `\`${store.reseller}\`` : "—", inline: true },
      { name: "Status", value: blacklisted ? "🚫 Blacklisted" : "✅ Monitored", inline: true },
      { name: "Previous Fetch", value: deltaStr, inline: true },
      {
        name: "Watch Target",
        value: overrideMinDiscount !== null ? `🎯 ≥ ${overrideMinDiscount}%` : "Not set",
        inline: true,
      },
      {
        name: "Last Updated",
        value: `<t:${unixSec(store.lastSeenAt)}:R>`,
        inline: true,
      },
      {
        name: "7-Day Stats",
        value: stats7d
          ? `Avg ${fmtPct(stats7d.avg)} · Max ${fmtPct(stats7d.max)} · Min ${fmtPct(stats7d.min)} (${stats7d.count} samples)`
          : "Not enough samples",
        inline: false,
      },
      {
        name: "30-Day Stats",
        value: stats30d
          ? `Avg ${fmtPct(stats30d.avg)} · Max ${fmtPct(stats30d.max)} · Min ${fmtPct(stats30d.min)} (${stats30d.count} samples)`
          : "Not enough samples",
        inline: false,
      }
    );

  const row = new ActionRowBuilder().addComponents(
    buildBlacklistButton(store.storeId, store.storeName, blacklisted)
  );

  return { embeds: [embed], components: [row] };
}
