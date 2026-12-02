import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

dotenv.config({ path: path.join(ROOT_DIR, ".env") });

export const DEFAULT_RULES = {
  // First fetch records baseline only so you don't get flooded on startup
  skipFirstRunNotify: true,

  // 1) Sudden jump compared to the immediately previous hourly snapshot
  jumpFromPrevious: {
    enabled: true,
    minJumpPct: 3.0,
    minDiscountPct: 3.0,
  },

  // 2) Significantly higher than recent N-day moving average
  jumpFromAverage: {
    enabled: true,
    lookbackDays: 7,
    minSamples: 6,
    minAboveAvgPct: 3.0,
    minDiscountPct: 3.0,
  },

  // 3) New N-day high (beats previous max by at least minBeatByPct)
  newHigh: {
    enabled: true,
    lookbackDays: 30,
    minSamples: 24,
    minBeatByPct: 0.5,
    minDiscountPct: 5.0,
  },

  // 4) Fixed global threshold (disabled by default; toggle on anytime via config or /rules)
  fixedThreshold: {
    enabled: false,
    minDiscountPct: 25.0,
  },

  // Anti-spam cooldown & cap
  cooldownHours: 12,
  reAlertIncreasePct: 2.0,
  maxAlertsPerRun: 25,
};

function deepMerge(base, override) {
  if (!override || typeof override !== "object" || Array.isArray(override)) {
    return structuredClone(base);
  }
  const result = structuredClone(base);
  for (const [key, value] of Object.entries(override)) {
    if (
      value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      result[key] &&
      typeof result[key] === "object" &&
      !Array.isArray(result[key])
    ) {
      result[key] = deepMerge(result[key], value);
    } else if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function mergeRules(base, override) {
  return deepMerge(base, override);
}

export function loadConfig(configPath = path.join(ROOT_DIR, "config.json")) {
  let fileConfig = {};
  if (fs.existsSync(configPath)) {
    const raw = fs.readFileSync(configPath, "utf8");
    fileConfig = JSON.parse(raw);
  }

  const envAllowedUsers = (process.env.DISCORD_ALLOWED_USER_IDS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  const allowedUserIds =
    envAllowedUsers.length > 0
      ? envAllowedUsers
      : Array.isArray(fileConfig.allowedUserIds)
        ? fileConfig.allowedUserIds.map(String)
        : [];

  const dbPathRaw = process.env.DB_PATH || fileConfig.dbPath || "data/cardbear.db";
  const dbPath = path.isAbsolute(dbPathRaw) ? dbPathRaw : path.resolve(ROOT_DIR, dbPathRaw);

  const fetchIntervalMinutes = Number(
    process.env.FETCH_INTERVAL_MINUTES || fileConfig.fetchIntervalMinutes || 60
  );

  const retentionDays = Number(
    process.env.RETENTION_DAYS || fileConfig.retentionDays || 180
  );

  return {
    rootDir: ROOT_DIR,
    configPath,
    dbPath,
    cardbearApiUrl:
      process.env.CARDBEAR_API_URL ||
      fileConfig.cardbearApiUrl ||
      "https://www.cardbear.com/api/json.php",
    requestTimeoutMs: Number(fileConfig.requestTimeoutMs || 20000),
    fetchIntervalMinutes:
      Number.isFinite(fetchIntervalMinutes) && fetchIntervalMinutes >= 1
        ? fetchIntervalMinutes
        : 60,
    retentionDays: Number.isFinite(retentionDays) && retentionDays >= 7 ? retentionDays : 180,
    discordToken: (process.env.DISCORD_BOT_TOKEN || "").trim(),
    discordChannelId: (process.env.DISCORD_CHANNEL_ID || "").trim(),
    discordGuildId: (process.env.DISCORD_GUILD_ID || "").trim(),
    allowedUserIds,
    defaultRules: mergeRules(DEFAULT_RULES, fileConfig.rules),
  };
}
