"use strict";

const https = require("node:https");

function isRateLimit(message) {
  return /(?:^|[^\d])-20\b|HTTP\s+429\b|too many requests|rate.?limit|try again later/i.test(String(message));
}

function isBalanceError(value) {
  const text = typeof value === "string" ? value : JSON.stringify(value || "");
  return /insufficient[_\s-]*(?:funds|balance)|not enough[_\s-]*(?:funds|balance)|(?:exceed|limit|10.{0,15}times).{0,100}balance|balance.{0,100}(?:exceed|limit)|недостаточн.{0,30}(?:средств|баланс)|лимит.{0,30}баланс/i.test(text);
}

function arrayPayload(payload, field = "data") {
  const rows = Array.isArray(payload) ? payload : payload?.[field];
  if (!Array.isArray(rows)) throw new Error("CSFloat: неизвестный формат ответа ордеров");
  return rows;
}

function seeds(value) {
  return [...new Set((value || []).map(Number))].sort((a, b) => a - b);
}

function sameConditions(order, query) {
  if (order.market_hash_name !== query.market_hash_name || order.expression) return false;
  const a = order.hybrid_properties || {};
  const b = query.hybrid_properties || {};
  if (Math.abs((a.min_float ?? 0) - (b.min_float ?? 0)) > 1e-8 ||
      Math.abs((a.max_float ?? 1) - (b.max_float ?? 1)) > 1e-8) return false;
  if (JSON.stringify(seeds(a.paint_seeds)) !== JSON.stringify(seeds(b.paint_seeds))) return false;
  if ((a.paint_index ?? null) !== (b.paint_index ?? null)) return false;
  return !a.applied_stickers?.length && !a.applied_keychains?.length &&
    a.min_keychain_pattern == null && a.max_keychain_pattern == null;
}

function remainingQuantity(order) {
  const qty = Number(order.qty);
  const bought = Number(order.bought_item_count ?? 0);
  if (!Number.isInteger(qty) || !Number.isInteger(bought) || qty < 0 || bought < 0 || bought > qty) {
    throw new Error("CSFloat: неизвестное количество ордера");
  }
  return qty - bought;
}

// A concrete item is a witness of competition, not evidence that two ranges
// are identical. Never use this predicate to adopt, cancel or replace an order.
function itemSatisfies(item, order) {
  if (!item || item.market_hash_name !== order.market_hash_name || order.expression) return false;
  const h = order.hybrid_properties || {};
  const supported = new Set(['min_float', 'max_float', 'paint_seeds', 'paint_index',
    'applied_stickers', 'applied_keychains', 'min_keychain_pattern', 'max_keychain_pattern']);
  if (Object.keys(h).some(key => !supported.has(key) && h[key] != null)) return false;
  if (h.applied_stickers?.length || h.applied_keychains?.length || h.min_keychain_pattern != null || h.max_keychain_pattern != null) return false;
  const min = h.min_float ?? 0, max = h.max_float ?? 1;
  // The input file explicitly uses >= min and < max. No epsilon/rounding:
  // 0.449999 and 0.45, or 0.07 and 0.07001, remain different conditions.
  if (![item.float_value, min, max].every(Number.isFinite) || min < 0 || max > 1 || min >= max || item.float_value < min || item.float_value >= max) return false;
  if (h.paint_index != null && item.paint_index !== h.paint_index) return false;
  if (h.paint_seeds?.length && !h.paint_seeds.includes(item.paint_seed)) return false;
  return true;
}

// similar-orders may aggregate several users at one price. Subtract only the
// verified orders of the browser account, preserving competitors at that price.
function competitorPrice(rows, ownOrders = []) {
  const quantities = new Map();
  for (const row of rows) {
    if (!Number.isSafeInteger(row.price) || row.price <= 0) {
      throw new Error("CSFloat: некорректная цена в центах");
    }
    quantities.set(row.price, (quantities.get(row.price) || 0) + remainingQuantity(row));
  }
  for (const row of ownOrders) {
    if (quantities.has(row.price)) {
      quantities.set(row.price, Math.max(0, quantities.get(row.price) - remainingQuantity(row)));
    }
  }
  const prices = [...quantities].filter(([, qty]) => qty > 0).map(([price]) => price);
  return prices.length ? Math.max(...prices) / 100 : null;
}

function candidatePrice(bestPrice, minPrice) {
  if (!Number.isFinite(bestPrice) || bestPrice <= 0 ||
      !Number.isFinite(minPrice) || minPrice < 0) return null;
  const step = bestPrice < 5 ? 0.01 : bestPrice < 10 ? 0.05 : bestPrice < 100 ? 0.1 :
    bestPrice < 500 ? 1 : bestPrice < 1000 ? 5 : 10;
  return Math.max(Math.round((bestPrice + step) * 100), Math.ceil(minPrice * 100)) / 100;
}

function targetPrice(bestPrice, minPrice, maxPrice) {
  if (!Number.isFinite(maxPrice) || maxPrice < minPrice) return null;
  const target = candidatePrice(bestPrice, minPrice);
  return target !== null && Math.round(target * 100) <= Math.floor(maxPrice * 100) ? target : null;
}

function requestJson(apiKey, method, route, body) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = https.request(new URL(route, "https://csfloat.com"), {
      method,
      headers: { Authorization: apiKey, Accept: "application/json",
        ...(bytes ? { "Content-Type": "application/json", "Content-Length": bytes.length } : {}) },
    }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("error", reject);
      res.on("data", chunk => { raw += chunk; });
      res.on("end", () => {
        let data;
        try { data = raw.trim() ? JSON.parse(raw) : (method === "DELETE" ? {} : null); } catch { data = null; }
        const message = JSON.stringify(data || "");
        if (res.statusCode >= 200 && res.statusCode < 300 && data && !data.error &&
            !(Number(data.code) < 0) && !isRateLimit(message)) {
          resolve(data);
        } else {
          const error = new Error(`CSFloat API: HTTP ${res.statusCode}${isRateLimit(message) ? " (-20)" : ""}`);
          error.status = res.statusCode;
          error.rateLimited = res.statusCode === 429 || isRateLimit(message);
          error.balanceLimited = !error.rateLimited && isBalanceError(data);
          error.apiCode = data?.code ?? data?.error?.code;
          if (error.balanceLimited) error.message += " (недостаточно баланса или превышен лимит суммы ордеров)";
          const retry = res.headers["retry-after"];
          error.retryMs = /^\d+(\.\d+)?$/.test(retry || "") ? Number(retry) * 1000 :
            Math.max(0, Date.parse(retry) - Date.now()) || 30000;
          reject(error);
        }
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error("CSFloat API: timeout")));
    req.on("error", reject);
    if (bytes) req.write(bytes);
    req.end();
  });
}

class ReaderPool {
  constructor(keys, transport = requestJson, report = () => {}, {
    intervalMs = 2000, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), shouldStop = () => false,
  } = {}) {
    this.accounts = [...new Set(keys)].map((key, index) => ({ key, index: index + 1, until: 0,
      nextAt: 0, intervalMs, failures: 0, disabled: false }));
    this.transport = transport;
    this.report = report;
    this.intervalMs = intervalMs;
    this.now = now;
    this.sleep = sleep;
    this.shouldStop = shouldStop;
    this.next = 0;
    this.queue = Promise.resolve();
  }
  request(method, route, body) {
    const job = this.queue.then(() => this.read(method, route, body));
    this.queue = job.catch(() => {});
    return job;
  }
  checkStop() {
    if (this.shouldStop()) throw Object.assign(Error("Остановка ожидания API."), { code: "BOT_STOPPED" });
  }
  async wait(ms) {
    const end = this.now() + ms;
    while (this.now() < end) {
      this.checkStop();
      await this.sleep(Math.min(1000, end - this.now()));
    }
    this.checkStop();
  }
  async read(method, route, body) {
    let transientFailures = 0;
    let waited = false;
    while (true) {
      this.checkStop();
      const available = this.accounts.filter(account => !account.disabled);
      if (!available.length) throw Object.assign(Error("Все ключи читателей отключены (401/403). Проверь ключи и доступ; обход остановлен."), { code: "READERS_DISABLED" });
      let account;
      for (let tried = 0; tried < this.accounts.length; tried++) {
        const candidate = this.accounts[this.next++ % this.accounts.length];
        if (!candidate.disabled && Math.max(candidate.until, candidate.nextAt) <= this.now()) { account = candidate; break; }
      }
      if (!account) {
        const delay = Math.max(1, Math.min(...available.map(a => Math.max(a.until, a.nextAt))) - this.now());
        if (delay >= 5000 || available.every(a => a.until > this.now())) {
          const cooling = available.some(a => a.until > this.now());
          const reason = !cooling ? "pacing" : available.some(a => a.until > this.now() && a.rateLimited) ? "rate-limit" : "network";
          this.report(`API читатели: жду ${Math.ceil(delay / 1000)} сек; затем повторю тот же запрос. Список предметов не пропускаю.`,
            { kind: "wait", reason, delayMs: delay });
          waited = true;
        }
        await this.wait(delay);
        continue;
      }
      account.nextAt = this.now() + account.intervalMs;
      try {
        const result = await this.transport(account.key, method, route, body);
        account.failures = 0;
        if (waited) this.report("API снова отвечает; продолжаю текущий предмет.", { kind: "resumed" });
        this.report(`API читатель #${account.index}: ${method} ${route} — OK`);
        return result;
      }
      catch (error) {
        if (error.status === 401 || error.status === 403) {
          account.disabled = true;
          this.report(`API читатель #${account.index}: ${error.status}; ключ отключён.`);
          continue;
        }
        const rateLimited = error.status === 429 || error.rateLimited || isRateLimit(error.message);
        if (!rateLimited && error.status && error.status !== 408 && error.status < 500) throw error;
        account.failures++;
        const backoff = Math.min(300000, 30000 * 2 ** Math.min(account.failures - 1, 4));
        const delay = Math.max(backoff, Number.isFinite(error.retryMs) ? error.retryMs : 0);
        account.until = this.now() + delay;
        account.rateLimited = rateLimited;
        if (rateLimited) account.intervalMs = Math.min(30000, Math.max(this.intervalMs, account.intervalMs * 2));
        this.report(`API читатель #${account.index}: ${rateLimited ? "429/-20" : error.status || "сбой соединения"}; пауза ${Math.ceil(delay / 1000)} сек.`);
        if (!rateLimited && ++transientFailures >= 3) throw error;
      }
    }
  }
}

module.exports = { isRateLimit, arrayPayload, sameConditions, remainingQuantity, itemSatisfies,
  competitorPrice, candidatePrice, targetPrice, ReaderPool, requestJson, isBalanceError };
