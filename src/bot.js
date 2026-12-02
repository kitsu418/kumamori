import {
  ActionRowBuilder,
  ButtonBuilder,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  REST,
  Routes,
} from "discord.js";
import { loadConfig } from "./config.js";
import { MonitorDB } from "./db.js";
import { formatRulesSummary } from "./engine.js";
import { runMonitorCycle } from "./monitor.js";
import { buildSlashCommands } from "./discord/commands.js";
import {
  buildAlertMessages,
  buildBaselineEmbed,
  buildBlacklistButton,
  buildCardDetailMessage,
  buildStatusEmbed,
  buildTopMessage,
} from "./discord/formatters.js";

const config = loadConfig();

if (!config.discordToken) {
  console.error("❌ Missing DISCORD_BOT_TOKEN in .env file.");
  process.exit(1);
}
if (!config.discordChannelId) {
  console.error("❌ Missing DISCORD_CHANNEL_ID in .env file.");
  process.exit(1);
}

const db = new MonitorDB(config.dbPath);

const client = new Client({
  intents: [GatewayIntentBits.Guilds],
});

let scheduleTimer = null;
let nextRunAt = null;
let consecutiveErrors = 0;

function isAuthorized(userId) {
  if (!config.allowedUserIds || config.allowedUserIds.length === 0) {
    return true;
  }
  return config.allowedUserIds.includes(userId);
}

async function getAlertChannel() {
  const channel = await client.channels.fetch(config.discordChannelId);
  if (!channel || !channel.isTextBased()) {
    throw new Error(`Channel ${config.discordChannelId} is not a valid text channel`);
  }
  return channel;
}

async function registerCommands() {
  const rest = new REST({ version: "10" }).setToken(config.discordToken);
  const body = buildSlashCommands();
  const appId = client.application.id;

  if (config.discordGuildId) {
    await rest.put(Routes.applicationGuildCommands(appId, config.discordGuildId), { body });
    console.log(
      `[Discord] Registered ${body.length} guild slash commands (guild=${config.discordGuildId})`
    );
  } else {
    await rest.put(Routes.applicationCommands(appId), { body });
    console.log(
      `[Discord] Registered ${body.length} global slash commands (may take a few minutes; set DISCORD_GUILD_ID for instant updates)`
    );
  }
}

async function executeFetchAndNotify({ notify = true, forceNotify = false, trigger = "schedule" } = {}) {
  console.log(`[Monitor] Fetching CardBear discounts (trigger=${trigger})...`);
  const result = await runMonitorCycle({ db, config, forceNotify });

  if (result.skipped) {
    console.log(`[Monitor] Skipped fetch: ${result.reason}`);
    return result;
  }

  consecutiveErrors = 0;
  console.log(
    `[Monitor] Fetch complete: total=${result.totalStores}, active=${result.activeStores}, alerts=${result.alerts.length}, cooldownSuppressed=${result.suppressedByCooldown}, blacklisted=${result.skippedBlacklisted}`
  );

  if (!notify) {
    return result;
  }

  const channel = await getAlertChannel();

  if (result.isBaselineRun) {
    await channel.send({
      embeds: [
        buildBaselineEmbed({
          totalStores: result.totalStores,
          activeStores: result.activeStores,
          fetchedAt: result.fetchedAt,
          rules: result.rules,
        }),
      ],
    });
    return result;
  }

  if (result.alerts.length > 0) {
    const messages = buildAlertMessages({
      alerts: result.alerts,
      truncatedCount: result.truncatedCount,
      fetchedAt: result.fetchedAt,
    });
    const sentAlerts = [];
    const batchSize = 5;

    for (let i = 0; i < messages.length; i += 1) {
      await channel.send(messages[i]);
      sentAlerts.push(...result.alerts.slice(i * batchSize, (i + 1) * batchSize));
    }
    db.recordNotifications(sentAlerts, Date.now());
  }

  return result;
}

function computeNextRunMs() {
  const intervalMs = config.fetchIntervalMinutes * 60 * 1000;
  if (config.fetchIntervalMinutes === 60) {
    // Align to the next top-of-hour (:00:05) so hourly snapshots are clean
    const now = new Date();
    const next = new Date(now);
    next.setMinutes(0, 5, 0);
    if (next.getTime() <= now.getTime() + 5000) {
      next.setHours(next.getHours() + 1);
    }
    return next.getTime();
  }
  return Date.now() + intervalMs;
}

function scheduleNextRun() {
  if (scheduleTimer) {
    clearTimeout(scheduleTimer);
  }
  nextRunAt = computeNextRunMs();
  const delay = Math.max(5000, nextRunAt - Date.now());
  console.log(
    `[Scheduler] Next scheduled fetch at ${new Date(nextRunAt).toISOString()} (in ${Math.round(delay / 1000)}s)`
  );

  scheduleTimer = setTimeout(async () => {
    try {
      await executeFetchAndNotify({ notify: true, forceNotify: false, trigger: "schedule" });
    } catch (err) {
      consecutiveErrors += 1;
      console.error("[Monitor] Scheduled fetch failed:", err);
      if (consecutiveErrors === 1 || consecutiveErrors % 3 === 0) {
        try {
          const channel = await getAlertChannel();
          await channel.send({
            embeds: [
              new EmbedBuilder()
                .setTitle("⚠️ CardBear Fetch Failed")
                .setColor(0xef4444)
                .setDescription(`Consecutive failures: ${consecutiveErrors}\n\`${err.message}\``)
                .setTimestamp(),
            ],
          });
        } catch (notifyErr) {
          console.error("[Discord] Failed to send error notification:", notifyErr);
        }
      }
    } finally {
      scheduleNextRun();
    }
  }, delay);
}

// ---- Interaction Handlers ----

function resolveSingleStore(query) {
  const matches = db.findStores(query, 5);
  if (matches.length === 0) return null;
  const exact = matches.find(
    (s) => s.storeId === query || s.storeName.toLowerCase() === query.toLowerCase()
  );
  return exact || matches[0];
}

async function handleAutocomplete(interaction) {
  const focused = interaction.options.getFocused(true);
  const query = String(focused.value || "").trim();

  if (
    interaction.commandName === "blacklist" &&
    interaction.options.getSubcommand() === "remove"
  ) {
    const bl = db.listBlacklist();
    const filtered = bl
      .filter(
        (b) =>
          !query ||
          b.storeName.toLowerCase().includes(query.toLowerCase()) ||
          b.storeId.includes(query)
      )
      .slice(0, 25);

    await interaction.respond(
      filtered.map((b) => ({
        name: `${b.storeName} (#${b.storeId}) — ${b.latestDiscount.toFixed(1)}%`,
        value: b.storeId,
      }))
    );
    return;
  }

  if (
    interaction.commandName === "watch" &&
    interaction.options.getSubcommand() === "remove"
  ) {
    const list = db.listStoreOverrides();
    const filtered = list
      .filter(
        (o) =>
          !query ||
          o.storeName.toLowerCase().includes(query.toLowerCase()) ||
          o.storeId.includes(query)
      )
      .slice(0, 25);

    await interaction.respond(
      filtered.map((o) => ({
        name: `${o.storeName} (#${o.storeId}) — target ≥${o.minDiscount}%`,
        value: o.storeId,
      }))
    );
    return;
  }

  const stores = db.findStores(query, 25);
  await interaction.respond(
    stores.map((s) => ({
      name: `${s.storeName} (#${s.storeId}) — ${s.discount.toFixed(1)}%`,
      value: s.storeId,
    }))
  );
}

async function handleButton(interaction) {
  const customId = interaction.customId || "";
  if (!customId.startsWith("bl_add:") && !customId.startsWith("bl_undo:")) {
    return;
  }

  if (!isAuthorized(interaction.user.id)) {
    await interaction.reply({
      content: "⛔ You do not have permission to modify the blacklist.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const [action, storeId] = customId.split(":");
  const store = db.getStoreById(storeId);
  const storeName = store?.storeName || `Store #${storeId}`;

  let nowBlacklisted = false;
  if (action === "bl_add") {
    db.addToBlacklist({
      storeId,
      storeName,
      addedBy: interaction.user.tag || interaction.user.username,
    });
    nowBlacklisted = true;
  } else {
    db.removeFromBlacklist(storeId);
    nowBlacklisted = false;
  }

  // Update the clicked button in-place on the original message
  const updatedRows = interaction.message.components.map((row) => {
    const newRow = new ActionRowBuilder();
    for (const comp of row.components) {
      if (comp.customId === customId) {
        newRow.addComponents(buildBlacklistButton(storeId, storeName, nowBlacklisted));
      } else {
        newRow.addComponents(ButtonBuilder.from(comp));
      }
    }
    return newRow;
  });

  await interaction.update({ components: updatedRows });
  await interaction.followUp({
    content: nowBlacklisted
      ? `🚫 Added **${storeName}** (\`#${storeId}\`) to the blacklist. You will no longer receive alerts for it.`
      : `↩️ Removed **${storeName}** (\`#${storeId}\`) from the blacklist. Monitoring resumed.`,
    flags: MessageFlags.Ephemeral,
  });
}

async function handleSlashCommand(interaction) {
  const { commandName } = interaction;

  if (commandName === "status") {
    const stats = db.getSystemStats();
    const rules = db.getRules(config.defaultRules);
    await interaction.reply({
      embeds: [
        buildStatusEmbed({
          stats,
          rules,
          nextRunAt,
          intervalMinutes: config.fetchIntervalMinutes,
        }),
      ],
    });
    return;
  }

  if (commandName === "check") {
    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({
        content: "⛔ You do not have permission to trigger a manual fetch.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const notify = interaction.options.getBoolean("notify") ?? true;
    const forceNotify = interaction.options.getBoolean("force") ?? false;
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    try {
      const result = await executeFetchAndNotify({
        notify,
        forceNotify,
        trigger: `manual:${interaction.user.username}`,
      });
      if (result.skipped) {
        await interaction.editReply(`⏳ ${result.reason}`);
        return;
      }
      await interaction.editReply(
        [
          `✅ Fetch completed! **${result.totalStores}** stores fetched (**${result.activeStores}** active).`,
          result.isBaselineRun
            ? "📌 Baseline run recorded (use `force:true` to evaluate rules immediately)."
            : `🔔 Matched **${result.totalMatched}**${notify ? `, sent **${result.alerts.length}** alert(s)` : " (notifications disabled for this check)"}; ${result.suppressedByCooldown} suppressed by cooldown, ${result.skippedBlacklisted} skipped by blacklist.`,
        ].join("\n")
      );
    } catch (err) {
      await interaction.editReply(`❌ Fetch failed: \`${err.message}\``);
    }
    return;
  }

  if (commandName === "top") {
    const limit = interaction.options.getInteger("limit") ?? 10;
    const minDiscount = interaction.options.getNumber("min_discount") ?? 0.01;
    const includeBlacklisted =
      interaction.options.getBoolean("include_blacklisted") ?? false;

    const stores = db.getTopStores({ limit, minDiscount, includeBlacklisted });
    await interaction.reply(
      buildTopMessage({ stores, minDiscount, includeBlacklisted })
    );
    return;
  }

  if (commandName === "card") {
    const query = interaction.options.getString("store", true);
    const store = resolveSingleStore(query);
    if (!store) {
      await interaction.reply({
        content: `No store matching \`${query}\` found (run \`/check\` first if no data has been fetched yet).`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    const summary = db.getStoreHistorySummary(store.storeId);
    await interaction.reply(buildCardDetailMessage(summary));
    return;
  }

  if (commandName === "blacklist") {
    const sub = interaction.options.getSubcommand();

    if (sub === "list") {
      const page = interaction.options.getInteger("page") ?? 1;
      const all = db.listBlacklist();
      if (all.length === 0) {
        await interaction.reply(
          "📋 The blacklist is currently empty. Click a Blacklist button on any alert/top list or use `/blacklist add`."
        );
        return;
      }
      const pageSize = 20;
      const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
      const clamped = Math.min(page, totalPages);
      const slice = all.slice((clamped - 1) * pageSize, clamped * pageSize);

      const lines = slice.map(
        (b, i) =>
          `**${(clamped - 1) * pageSize + i + 1}.** ${b.storeName} (\`#${b.storeId}\`) · current ${b.latestDiscount.toFixed(1)}%${b.reason ? ` · _${b.reason}_` : ""}`
      );

      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle(`🚫 Blacklist (${all.length} total, page ${clamped}/${totalPages})`)
            .setColor(0x64748b)
            .setDescription(lines.join("\n")),
        ],
      });
      return;
    }

    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({
        content: "⛔ You do not have permission to modify the blacklist.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "add") {
      const query = interaction.options.getString("store", true);
      const reason = interaction.options.getString("reason") || "";
      const store = resolveSingleStore(query);
      if (!store) {
        await interaction.reply({
          content: `No store matching \`${query}\` found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      db.addToBlacklist({
        storeId: store.storeId,
        storeName: store.storeName,
        addedBy: interaction.user.tag || interaction.user.username,
        reason,
      });
      await interaction.reply(
        `🚫 Added **${store.storeName}** (\`#${store.storeId}\`) to the blacklist.`
      );
      return;
    }

    if (sub === "remove") {
      const query = interaction.options.getString("store", true);
      const bl = db.listBlacklist();
      const target =
        bl.find((b) => b.storeId === query) ||
        bl.find((b) => b.storeName.toLowerCase() === query.toLowerCase()) ||
        bl.find((b) => b.storeName.toLowerCase().includes(query.toLowerCase()));

      if (!target) {
        await interaction.reply({
          content: `No blacklisted store matching \`${query}\` found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      db.removeFromBlacklist(target.storeId);
      await interaction.reply(
        `✅ Removed **${target.storeName}** (\`#${target.storeId}\`) from the blacklist. Monitoring resumed.`
      );
      return;
    }
  }

  if (commandName === "rules") {
    const sub = interaction.options.getSubcommand();
    const current = db.getRules(config.defaultRules);

    if (sub === "view") {
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle("⚙️ Active Notification Rules")
            .setColor(0x6366f1)
            .setDescription(formatRulesSummary(current)),
        ],
      });
      return;
    }

    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({
        content: "⛔ You do not have permission to modify notification rules.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "reset") {
      const saved = db.saveRules(config.defaultRules);
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle("♻️ Rules Reset to Defaults")
            .setColor(0x6366f1)
            .setDescription(formatRulesSummary(saved)),
        ],
      });
      return;
    }

    if (sub === "set") {
      const updated = structuredClone(current);
      const opt = interaction.options;

      if (opt.getBoolean("jump_enabled") !== null) {
        updated.jumpFromPrevious.enabled = opt.getBoolean("jump_enabled");
      }
      if (opt.getNumber("jump_min") !== null) {
        updated.jumpFromPrevious.minJumpPct = opt.getNumber("jump_min");
      }
      if (opt.getBoolean("avg_enabled") !== null) {
        updated.jumpFromAverage.enabled = opt.getBoolean("avg_enabled");
      }
      if (opt.getInteger("avg_days") !== null) {
        updated.jumpFromAverage.lookbackDays = opt.getInteger("avg_days");
      }
      if (opt.getNumber("avg_min_above") !== null) {
        updated.jumpFromAverage.minAboveAvgPct = opt.getNumber("avg_min_above");
      }
      if (opt.getBoolean("newhigh_enabled") !== null) {
        updated.newHigh.enabled = opt.getBoolean("newhigh_enabled");
      }
      if (opt.getInteger("newhigh_days") !== null) {
        updated.newHigh.lookbackDays = opt.getInteger("newhigh_days");
      }
      if (opt.getNumber("newhigh_min_beat") !== null) {
        updated.newHigh.minBeatByPct = opt.getNumber("newhigh_min_beat");
      }
      if (opt.getBoolean("fixed_enabled") !== null) {
        updated.fixedThreshold.enabled = opt.getBoolean("fixed_enabled");
      }
      if (opt.getNumber("fixed_min") !== null) {
        updated.fixedThreshold.minDiscountPct = opt.getNumber("fixed_min");
      }
      if (opt.getNumber("cooldown_hours") !== null) {
        updated.cooldownHours = opt.getNumber("cooldown_hours");
      }
      if (opt.getInteger("max_alerts") !== null) {
        updated.maxAlertsPerRun = opt.getInteger("max_alerts");
      }

      const saved = db.saveRules(updated);
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle("✅ Notification Rules Updated")
            .setColor(0x10b981)
            .setDescription(formatRulesSummary(saved)),
        ],
      });
      return;
    }
  }

  if (commandName === "watch") {
    const sub = interaction.options.getSubcommand();

    if (sub === "list") {
      const list = db.listStoreOverrides();
      if (list.length === 0) {
        await interaction.reply(
          "🎯 No custom per-store watch targets configured. Use `/watch set store:Amazon threshold:5` to add one."
        );
        return;
      }
      const lines = list.map(
        (o, idx) =>
          `**${idx + 1}.** ${o.storeName} (\`#${o.storeId}\`) — target **≥ ${o.minDiscount}%** (current ${o.latestDiscount.toFixed(2)}%)`
      );
      await interaction.reply({
        embeds: [
          new EmbedBuilder()
            .setTitle(`🎯 Watched Stores (${list.length} total)`)
            .setColor(0xf59e0b)
            .setDescription(lines.join("\n")),
        ],
      });
      return;
    }

    if (!isAuthorized(interaction.user.id)) {
      await interaction.reply({
        content: "⛔ You do not have permission to modify watch targets.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (sub === "set") {
      const query = interaction.options.getString("store", true);
      const threshold = interaction.options.getNumber("threshold", true);
      const store = resolveSingleStore(query);
      if (!store) {
        await interaction.reply({
          content: `No store matching \`${query}\` found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      db.setStoreOverride(store.storeId, threshold);
      await interaction.reply(
        `🎯 Set watch target for **${store.storeName}** (\`#${store.storeId}\`): **≥ ${threshold}%** (current ${store.discount.toFixed(2)}%).`
      );
      return;
    }

    if (sub === "remove") {
      const query = interaction.options.getString("store", true);
      const list = db.listStoreOverrides();
      const target =
        list.find((o) => o.storeId === query) ||
        list.find((o) => o.storeName.toLowerCase() === query.toLowerCase()) ||
        list.find((o) => o.storeName.toLowerCase().includes(query.toLowerCase()));

      if (!target) {
        await interaction.reply({
          content: `No watch target matching \`${query}\` found.`,
          flags: MessageFlags.Ephemeral,
        });
        return;
      }
      db.removeStoreOverride(target.storeId);
      await interaction.reply(
        `✅ Removed watch target for **${target.storeName}** (\`#${target.storeId}\`).`
      );
    }
  }
}

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isAutocomplete()) {
      await handleAutocomplete(interaction);
    } else if (interaction.isButton()) {
      await handleButton(interaction);
    } else if (interaction.isChatInputCommand()) {
      await handleSlashCommand(interaction);
    }
  } catch (err) {
    console.error("[Discord] Interaction error:", err);
    if (interaction.isRepliable()) {
      const msg = `❌ Error: \`${err.message}\``;
      if (interaction.deferred || interaction.replied) {
        await interaction.followUp({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
      } else {
        await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
      }
    }
  }
});

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`[Discord] Bot online as ${readyClient.user.tag}`);

  try {
    await registerCommands();
  } catch (err) {
    console.error("[Discord] Failed to register slash commands:", err);
  }

  // Run an initial fetch on startup if DB has never run or last run was > interval ago
  const stats = db.getSystemStats();
  const intervalMs = config.fetchIntervalMinutes * 60 * 1000;
  const shouldRunImmediately =
    !stats.lastRun ||
    stats.lastRun.status !== "ok" ||
    Date.now() - stats.lastRun.startedAt >= intervalMs;

  if (shouldRunImmediately) {
    try {
      await executeFetchAndNotify({ notify: true, forceNotify: false, trigger: "startup" });
    } catch (err) {
      console.error("[Monitor] Startup fetch failed:", err);
    }
  }

  scheduleNextRun();
});

function shutdown(signal) {
  console.log(`[System] Received ${signal}, shutting down cleanly...`);
  if (scheduleTimer) clearTimeout(scheduleTimer);
  client.destroy();
  db.close();
  process.exit(0);
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

client.login(config.discordToken).catch((err) => {
  console.error("❌ Discord login failed:", err);
  db.close();
  process.exit(1);
});
