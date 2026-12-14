"use strict";

const https = require("node:https");

function isRateLimit(message) {
  return /(?:^|[^\d])-20\b|HTTP\s+429\b|too many requests|rate.?limit|try again later/i.test(String(message));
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
  constructor(keys, transport = requestJson, report = () => {}) {
    this.accounts = [...new Set(keys)].map((key, index) => ({ key, index: index + 1, until: 0, disabled: false }));
    this.transport = transport;
    this.report = report;
    this.next = 0;
  }
  async request(method, route, body) {
    for (let tried = 0; tried < this.accounts.length; tried++) {
      const account = this.accounts[this.next++ % this.accounts.length];
      if (account.disabled || account.until > Date.now()) continue;
      try {
        const result = await this.transport(account.key, method, route, body);
        this.report(`API читатель #${account.index}: ${method} ${route} — OK`);
        return result;
      }
      catch (error) {
        if (error.status === 401 || error.status === 403) account.disabled = true;
        else account.until = Date.now() + Math.max(30000, error.retryMs || 0);
        this.report(`API читатель #${account.index}: ${error.status || "сбой соединения"}; ${account.disabled ? "ключ отключён" : "пауза"}`);
      }
    }
    throw new Error("CSFloat: API-аккаунты недоступны или ожидают окончания паузы; проверка пропущена");
  }
}

module.exports = { isRateLimit, arrayPayload, sameConditions, remainingQuantity,
  competitorPrice, candidatePrice, targetPrice, ReaderPool, requestJson };
