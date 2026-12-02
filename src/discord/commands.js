import { SlashCommandBuilder } from "discord.js";

export function buildSlashCommands() {
  return [
    new SlashCommandBuilder()
      .setName("status")
      .setDescription("Show CardBear monitor status, next fetch time, and active rules"),

    new SlashCommandBuilder()
      .setName("check")
      .setDescription("Manually trigger a CardBear discount fetch right now")
      .addBooleanOption((opt) =>
        opt
          .setName("notify")
          .setDescription("Send matching alerts to the monitor channel (default: true)")
          .setRequired(false)
      )
      .addBooleanOption((opt) =>
        opt
          .setName("force")
          .setDescription("Ignore first-run baseline skip and evaluate rules immediately (default: false)")
          .setRequired(false)
      ),

    new SlashCommandBuilder()
      .setName("top")
      .setDescription("Show top discounted gift cards with one-click blacklist buttons")
      .addIntegerOption((opt) =>
        opt
          .setName("limit")
          .setDescription("Number of stores to display (1-15, default: 10)")
          .setMinValue(1)
          .setMaxValue(15)
          .setRequired(false)
      )
      .addNumberOption((opt) =>
        opt
          .setName("min_discount")
          .setDescription("Minimum discount percentage filter (default: > 0%)")
          .setMinValue(0)
          .setMaxValue(99)
          .setRequired(false)
      )
      .addBooleanOption((opt) =>
        opt
          .setName("include_blacklisted")
          .setDescription("Include blacklisted stores in the list (default: false)")
          .setRequired(false)
      ),

    new SlashCommandBuilder()
      .setName("card")
      .setDescription("Look up a gift card's current discount, history stats, and blacklist status")
      .addStringOption((opt) =>
        opt
          .setName("store")
          .setDescription("Store name or Store ID")
          .setRequired(true)
          .setAutocomplete(true)
      ),

    new SlashCommandBuilder()
      .setName("blacklist")
      .setDescription("Manage gift card blacklist (blacklisted stores never trigger alerts)")
      .addSubcommand((sub) =>
        sub
          .setName("list")
          .setDescription("List all blacklisted stores")
          .addIntegerOption((opt) =>
            opt
              .setName("page")
              .setDescription("Page number (20 items per page)")
              .setMinValue(1)
              .setRequired(false)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("add")
          .setDescription("Add a store to the blacklist")
          .addStringOption((opt) =>
            opt
              .setName("store")
              .setDescription("Store name or Store ID")
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addStringOption((opt) =>
            opt
              .setName("reason")
              .setDescription("Optional note or reason")
              .setRequired(false)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("remove")
          .setDescription("Remove a store from the blacklist")
          .addStringOption((opt) =>
            opt
              .setName("store")
              .setDescription("Blacklisted store name or ID")
              .setRequired(true)
              .setAutocomplete(true)
          )
      ),

    new SlashCommandBuilder()
      .setName("rules")
      .setDescription("View or adjust notification trigger rules")
      .addSubcommand((sub) =>
        sub.setName("view").setDescription("View all active notification rules")
      )
      .addSubcommand((sub) =>
        sub
          .setName("set")
          .setDescription("Update notification trigger rules (only provide options you want to change)")
          .addBooleanOption((opt) =>
            opt.setName("jump_enabled").setDescription("Toggle: sudden jump vs previous fetch")
          )
          .addNumberOption((opt) =>
            opt
              .setName("jump_min")
              .setDescription("Min percentage-point jump vs previous (e.g. 3 for +3%)")
              .setMinValue(0.1)
              .setMaxValue(80)
          )
          .addBooleanOption((opt) =>
            opt.setName("avg_enabled").setDescription("Toggle: above N-day moving average")
          )
          .addIntegerOption((opt) =>
            opt
              .setName("avg_days")
              .setDescription("Lookback days for moving average (default: 7)")
              .setMinValue(1)
              .setMaxValue(180)
          )
          .addNumberOption((opt) =>
            opt
              .setName("avg_min_above")
              .setDescription("Min percentage points above moving average (e.g. 3 for +3%)")
              .setMinValue(0.1)
              .setMaxValue(80)
          )
          .addBooleanOption((opt) =>
            opt.setName("newhigh_enabled").setDescription("Toggle: new N-day high")
          )
          .addIntegerOption((opt) =>
            opt
              .setName("newhigh_days")
              .setDescription("Lookback days for new high (default: 30)")
              .setMinValue(1)
              .setMaxValue(180)
          )
          .addNumberOption((opt) =>
            opt
              .setName("newhigh_min_beat")
              .setDescription("Min percentage points above prior high (default: 0.5)")
              .setMinValue(0.1)
              .setMaxValue(50)
          )
          .addBooleanOption((opt) =>
            opt.setName("fixed_enabled").setDescription("Toggle: fixed global discount threshold")
          )
          .addNumberOption((opt) =>
            opt
              .setName("fixed_min")
              .setDescription("Fixed global minimum discount percentage (e.g. 25 for ≥25%)")
              .setMinValue(1)
              .setMaxValue(95)
          )
          .addNumberOption((opt) =>
            opt
              .setName("cooldown_hours")
              .setDescription("Per-store alert cooldown in hours (default: 12)")
              .setMinValue(0)
              .setMaxValue(168)
          )
          .addIntegerOption((opt) =>
            opt
              .setName("max_alerts")
              .setDescription("Max alerts sent per fetch run (default: 25)")
              .setMinValue(1)
              .setMaxValue(50)
          )
      )
      .addSubcommand((sub) =>
        sub.setName("reset").setDescription("Reset all rules to defaults from config.json")
      ),

    new SlashCommandBuilder()
      .setName("watch")
      .setDescription("Set custom target discount thresholds for specific stores (e.g. Amazon ≥ 4%)")
      .addSubcommand((sub) =>
        sub.setName("list").setDescription("List all custom per-store watch targets")
      )
      .addSubcommand((sub) =>
        sub
          .setName("set")
          .setDescription("Set a target discount threshold for a specific store")
          .addStringOption((opt) =>
            opt
              .setName("store")
              .setDescription("Store name or Store ID")
              .setRequired(true)
              .setAutocomplete(true)
          )
          .addNumberOption((opt) =>
            opt
              .setName("threshold")
              .setDescription("Target discount percentage (e.g. 5 for ≥5%)")
              .setMinValue(0.5)
              .setMaxValue(95)
              .setRequired(true)
          )
      )
      .addSubcommand((sub) =>
        sub
          .setName("remove")
          .setDescription("Remove a store's custom watch target")
          .addStringOption((opt) =>
            opt
              .setName("store")
              .setDescription("Watched store name or Store ID")
              .setRequired(true)
              .setAutocomplete(true)
          )
      ),
  ].map((cmd) => cmd.toJSON());
}
