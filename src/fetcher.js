const DEFAULT_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "application/json, text/plain, */*",
  "Accept-Language": "en-US,en;q=0.9",
  Referer: "https://www.cardbear.com/gift-cards",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function parseDiscount(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return 0;
  }
  const num = Number.parseFloat(String(raw).replace("%", "").trim());
  if (!Number.isFinite(num) || num < 0) {
    return 0;
  }
  return Math.round(num * 100) / 100;
}

export function normalizeDiscounts(payload) {
  if (!payload || !Array.isArray(payload.discounts)) {
    throw new Error("Invalid CardBear API response: missing discounts array");
  }

  const byId = new Map();
  for (const item of payload.discounts) {
    if (!item || item.id === undefined || item.id === null) {
      continue;
    }
    const storeId = String(item.id).trim();
    const storeName = String(item.storeName || "").trim();
    if (!storeId || !storeName) {
      continue;
    }
    const url = String(item.url || `https://www.cardbear.com/gift-card-discount/${storeId}`).trim();
    const discount = parseDiscount(item.highestDiscount);
    const reseller = String(item.highestDiscountReseller || "").trim();

    const existing = byId.get(storeId);
    if (!existing || discount > existing.discount) {
      byId.set(storeId, {
        storeId,
        storeName,
        url,
        discount,
        reseller,
      });
    }
  }

  const stores = Array.from(byId.values());
  if (stores.length === 0) {
    throw new Error("CardBear API returned 0 valid stores");
  }
  return stores;
}

export async function fetchCardBearDiscounts({
  apiUrl = "https://www.cardbear.com/api/json.php",
  timeoutMs = 20000,
  retries = 3,
  fetchImpl = globalThis.fetch,
} = {}) {
  let lastError = null;

  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchImpl(apiUrl, {
        method: "GET",
        headers: DEFAULT_HEADERS,
        signal: controller.signal,
      });

      if (!response.ok) {
        const err = new Error(`CardBear HTTP ${response.status} ${response.statusText}`);
        err.status = response.status;
        throw err;
      }

      const payload = await response.json();
      const stores = normalizeDiscounts(payload);
      return {
        fetchedAt: Date.now(),
        stores,
      };
    } catch (err) {
      lastError = err;
      const retryable = !err.status || err.status >= 500 || err.status === 429;
      if (attempt < retries && retryable) {
        await sleep(attempt * 2000);
        continue;
      }
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError || new Error("Failed to fetch CardBear discounts");
}
