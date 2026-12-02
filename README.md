# CardBear Gift Card Monitor (gc-monitor)

Hourly monitor for all gift card discounts on [CardBear](https://www.cardbear.com) (~966 stores / ~633 active), with local SQLite history tracking, flexible Discord Bot alerts, and one-click blacklist management (starting with an empty blacklist).

## Features

- **Hourly Full Snapshot**: Fetches CardBear's JSON API (`api/json.php`) in a single request on the hour (`:00`), storing historical discount snapshots in local SQLite (`data/cardbear.db`).
- **Flexible Trigger Engine (hot-tunable via Discord)**:
  - **First-run baseline protection** (default: ON): Initial fetch records the baseline and sends a single summary embed instead of flooding alerts.
  - **Jump vs previous fetch** (default: ON): Triggers when a store jumps by `≥ +3%` and current discount is `≥ 3%`.
  - **Above 7-day moving average** (default: ON): Triggers when `≥ +3%` above its 7-day average (requires ≥ 6 samples).
  - **New 30-day high** (default: ON): Triggers when beating its 30-day high by `≥ +0.5%` (requires ≥ 24 samples, discount `≥ 5%`).
  - **Fixed global threshold** (default: OFF): Toggle on anytime via `/rules set` (e.g. alert on any store `≥ 25%`).
  - **Per-store watch targets** (`/watch`): Set custom targets for specific brands (e.g. Amazon `≥ 4%`, Target `≥ 10%`).
  - **Smart cooldown**: Default 12-hour cooldown per store; automatically re-alerts inside the cooldown window if the discount climbs another `≥ +2%`.
- **Blacklist-First Workflow (starts empty)**:
  - Every alert embed and `/top` response includes **`🚫 Blacklist <Store>`** buttons for one-click blacklisting (click again to unblock).
  - Also manageable via `/blacklist add|remove|list` (with autocomplete) or the local CLI.

---

## Quick Start

### 1. Create a Discord Bot

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application**.
2. Open **Bot**:
   - Click **Reset Token** and copy `DISCORD_BOT_TOKEN`.
   - **No Privileged Gateway Intents are required** (slash commands + buttons only need `Guilds`).
3. Open **OAuth2 → URL Generator**:
   - **Scopes**: `bot`, `applications.commands`
   - **Bot Permissions**: `View Channels`, `Send Messages`, `Embed Links`
   - Open the generated invite URL to add the bot to your server.
4. Enable **Developer Mode** in Discord (**Settings → Advanced → Developer Mode**):
   - Right-click the alert channel → **Copy Channel ID** (`DISCORD_CHANNEL_ID`)
   - Right-click your server icon → **Copy Server ID** (`DISCORD_GUILD_ID`, enables instant slash command sync)

### 2. Configure `.env`

Edit `/home/rocky/gc-monitor/.env`:

```ini
DISCORD_BOT_TOKEN=your_bot_token
DISCORD_CHANNEL_ID=your_channel_id
DISCORD_GUILD_ID=your_guild_id
# Optional: comma-separated user IDs allowed to modify blacklist/rules (empty = allow all)
DISCORD_ALLOWED_USER_IDS=
```

### 3. Run as a Background Service (`systemd --user`)

The user unit is installed at `~/.config/systemd/user/gc-monitor.service` with user linger enabled (`Linger=yes`):

```bash
# Start / restart the bot
systemctl --user start gc-monitor
systemctl --user restart gc-monitor

# Check status and live logs
systemctl --user status gc-monitor
journalctl --user -u gc-monitor -f
```

---

## Discord Slash Commands

| Command | Description |
| --- | --- |
| `/status` | Show last fetch result, next scheduled run countdown, store/blacklist counts, and active rules |
| `/check [notify] [force]` | Manually fetch CardBear discounts right now (`force:true` bypasses first-run baseline skip) |
| `/top [limit] [min_discount] [include_blacklisted]` | Browse top discounted gift cards with one-click **Blacklist** buttons |
| `/card <store>` | Inspect a store's current discount, reseller, 7d/30d stats, blacklist status, and toggle button |
| `/blacklist list [page]` | Paginated list of blacklisted stores |
| `/blacklist add <store> [reason]` | Add a store to the blacklist (with autocomplete) |
| `/blacklist remove <store>` | Remove a store from the blacklist (with autocomplete) |
| `/rules view` | Show all active trigger rules |
| `/rules set ...` | Update any trigger threshold or toggle live from Discord (persisted in SQLite) |
| `/rules reset` | Reset rules back to `config.json` defaults |
| `/watch set <store> <threshold>` | Set a custom target discount for a specific store (e.g. Amazon `≥ 4%`) |
| `/watch list` / `/watch remove <store>` | List or remove custom watch targets |

---

## Local CLI

```bash
pnpm run fetch -- --dry-run            # Test fetching once without writing to DB
pnpm run cli -- top 20                 # Show current Top 20 discounts
pnpm run cli -- card Amazon            # Inspect a single store
pnpm run cli -- blacklist list         # List blacklisted stores
pnpm run cli -- blacklist add "Boston Market" "not interested"
pnpm run cli -- blacklist remove "Boston Market"
pnpm run cli -- rules                  # Show active rules
pnpm run cli -- stats                  # Show DB and run statistics
pnpm test                              # Run unit & integration tests
```

## Project Layout

```text
gc-monitor/
├── config.json                 # Default fetch & rule configuration
├── .env.example / .env         # Discord credentials & environment settings
├── deploy/gc-monitor.service   # systemd user service definition
├── data/cardbear.db            # SQLite history, blacklist, and rules DB (auto-created)
├── src/
│   ├── bot.js                  # Discord Bot entrypoint + hourly scheduler
│   ├── cli.js                  # Local CLI utility
│   ├── config.js               # Config & default rules loader
│   ├── fetcher.js              # CardBear API client with retries
│   ├── db.js                   # SQLite storage layer (Node 22 built-in node:sqlite)
│   ├── engine.js               # Rule evaluation & cooldown engine
│   ├── monitor.js              # Single-run orchestration
│   └── discord/
│       ├── commands.js         # Slash command schemas
│       └── formatters.js       # Discord embeds & interactive button builders
└── test/monitor.test.js        # Unit & integration tests
```
