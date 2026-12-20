"use strict";

const fs = require("node:fs");
const path = require("node:path");
const market = require("./csfloat-bot24-market");
const VERSION = "24.API.4";
const phases = { 415: "ruby", 416: "sapphire", 417: "black pearl", 418: "phase 1", 419: "phase 2",
  420: "phase 3", 421: "phase 4", 568: "emerald", 569: "phase 1", 570: "phase 2", 571: "phase 3", 572: "phase 4",
  617: "black pearl", 618: "phase 2", 619: "sapphire", // Butterfly Knife, Shadow Daggers
  852: "phase 1", 853: "phase 2", 854: "phase 3", 855: "phase 4", // Talon Knife
  1119: "emerald", 1120: "phase 1", 1121: "phase 2", 1122: "phase 3", 1123: "phase 4" }; // Glock-18

function validateConfig(config) {
  const key = value => typeof value === "string" && value.trim() && !/PASTE_|REPLACE_|ВСТАВЬТЕ/.test(value);
  if (!key(config.traderApiKey)) throw Error("В config.json заполните traderApiKey: ключ основного аккаунта.");
  if (!Array.isArray(config.readerApiKeys) || !config.readerApiKeys.length || !config.readerApiKeys.every(key)) {
    throw Error("В config.json заполните readerApiKeys: ключи аккаунтов для чтения рынка.");
  }
  config = { ...config, traderApiKey: config.traderApiKey.trim(), readerApiKeys: [...new Set(config.readerApiKeys.map(k => k.trim()))] };
  if (config.readerApiKeys.includes(config.traderApiKey)) throw Error("Ключ основы нельзя использовать как читателя. Укажите ключ другого аккаунта.");
  if (!Number.isFinite(config.intervalSeconds) || config.intervalSeconds < 12) throw Error("intervalSeconds должен быть не меньше 12.");
  config.readerIntervalSeconds ??= 2;
  if (!Number.isFinite(config.readerIntervalSeconds) || config.readerIntervalSeconds < 1) throw Error("readerIntervalSeconds должен быть не меньше 1.");
  return config;
}

function parseSkins(text) {
  return text.replace(/^\uFEFF/, "").split(/\r?\n/).map((line, index) => ({ line: line.trim(), index }))
    .filter(({ line }) => line && !line.startsWith("#")).map(({ line, index }) => {
      const match = line.match(/^(?:(\d+)\s+)?(.+?)\s*>=\s*([\d.]+)\s*<\s*([\d.]+)\s+([\d.]+)\s*-\s*([\d.]+)\s*(.*?)\s+(https:\/\/csfloat\.com\/item\/\d+)(?:[/?#]\S*)?$/);
      if (!match) throw Error(`Строка ${index + 1}: неверный формат предмета.`);
      const [, qty, name, min, max, low, high, rawSeeds, url] = match;
      const skin = { name, quantity: Number(qty || 1), minFloat: Number(min), maxFloat: Number(max),
        minPrice: Number(low), maxPrice: Number(high), url,
        paintSeeds: rawSeeds.trim() ? [...new Set(rawSeeds.trim().split(/\s+/).map(Number))].sort((a, b) => a - b) : [] };
      if (!Number.isSafeInteger(skin.quantity) || skin.quantity < 1 ||
          ![skin.minFloat, skin.maxFloat, skin.minPrice, skin.maxPrice].every(Number.isFinite) ||
          skin.minFloat < 0 || skin.maxFloat > 1 || skin.minFloat >= skin.maxFloat ||
          skin.minPrice < 0 || skin.maxPrice < skin.minPrice ||
          skin.paintSeeds.some(seed => !Number.isInteger(seed) || seed < 0 || seed > 1000)) {
        throw Error(`Строка ${index + 1}: проверьте количество, float, цены и паттерны.`);
      }
      skin.phase = name.match(/\b(phase\s*[1-4]|ruby|sapphire|emerald|black pearl)\b/i)?.[1].toLowerCase().replace(/phase\s*/, "phase ") || null;
      return skin;
    });
}

function strategyKey(query) { return JSON.stringify(query); }
function ownMatching(orders, query) { return orders.filter(order => market.sameConditions(order, query)); }
function atomicSave(file, state) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(state, null, 2));
  fs.renameSync(file + ".tmp", file);
}

class ApiBot {
  constructor(config, { transport = market.requestJson, log = console.log, state = { version: 1, strategies: {} }, save = () => {}, shouldStop = () => false, notify = async () => {}, readerOptions = {} } = {}) {
    this.config = validateConfig(config);
    this.transport = transport;
    this.log = log;
    this.state = state;
    if (state.version !== 1 || !state.strategies || Array.isArray(state.strategies)) throw Error("Неверный формат api-state.json. Не удаляйте файл; проверьте его копию.");
    this.save = () => save(this.state);
    this.shouldStop = shouldStop;
    this.readers = new market.ReaderPool(this.config.readerApiKeys, transport, log, {
      intervalMs: this.config.readerIntervalSeconds * 1000, ...readerOptions, shouldStop: () => this.shouldStop() || this.stopped,
    });
    this.listings = new Map();
    this.traderUntil = 0;
    this.stopped = false;
    this.shouldStop = shouldStop;
    this.notify = async message => { try { await notify(message); } catch { this.log("Telegram: не удалось отправить уведомление."); } };
  }

  async trader(method, route, body) {
    if (this.traderUntil > Date.now()) throw Error("Основной API-аккаунт ожидает окончания паузы.");
    this.log(`API ОСНОВА: ${method} ${route}`);
    try { return await this.transport(this.config.traderApiKey, method, route, body); }
    catch (error) {
      if (error.rateLimited || market.isRateLimit(error.message)) {
        this.traderUntil = Date.now() + Math.max(30000, error.retryMs || 0);
        this.log("API ОСНОВА: -20/429, пауза; торговые операции не повторяются вслепую.");
      }
      if (error.status === 401 || error.status === 403) {
        this.stopped = true;
        this.stopReason = "Основной API-ключ отклонён (401/403). Проверь ключ и доступ к торговым методам.";
      }
      throw error;
    }
  }

  async ownOrders() {
    const orders = [], seen = new Set();
    for (let page = 0; page < 10000; page++) {
      const data = await this.trader("GET", `/api/v1/me/buy-orders?page=${page}&limit=100`);
      const batch = market.arrayPayload(data, "orders");
      for (const order of batch) {
        if (!/^\d+$/.test(String(order.id)) || seen.has(String(order.id))) throw Error("Неполный или повторяющийся список своих ордеров.");
        market.remainingQuantity(order);
        seen.add(String(order.id)); orders.push(order);
      }
      if (!batch.length || (Number.isInteger(data.count) && orders.length >= data.count)) {
        if (Number.isInteger(data.count) && orders.length !== data.count) throw Error("Количество своих ордеров не совпало с ответом API.");
        return orders;
      }
    }
    throw Error("Превышено число страниц своих ордеров.");
  }

  async query(skin) {
    const id = skin.url.match(/\/item\/(\d+)/)[1];
    if (!this.listings.has(id)) {
      const data = await this.readers.request("GET", `/api/v1/listings/${id}`);
      const item = data.item || data.data?.item;
      if (!item?.market_hash_name) throw Error("API не вернул название предмета по ссылке.");
      this.listings.set(id, item);
    }
    const item = this.listings.get(id);
    const hybrid = { min_float: skin.minFloat, max_float: skin.maxFloat };
    if (skin.paintSeeds.length) hybrid.paint_seeds = [...skin.paintSeeds];
    if (skin.phase) {
      const actualPhase = Number.isInteger(item.paint_index) ? phases[item.paint_index] : null;
      if (!actualPhase) throw Error(`Фаза не определена: paint_index=${item.paint_index ?? "нет"}, ожидается ${skin.phase}; проверка пропущена.`);
      if (actualPhase !== skin.phase) throw Error(`Фаза по ссылке не совпала: ожидалась ${skin.phase}, получена ${actualPhase}, paint_index=${item.paint_index}; проверка пропущена.`);
      hybrid.paint_index = item.paint_index;
    }
    return { market_hash_name: item.market_hash_name, hybrid_properties: hybrid };
  }

  async cycle(skins, trade = false) {
    // One paginated account snapshot per cycle, not per item. Fresh snapshots only around writes.
    let orders = await this.ownOrders();
    this.log(`API ОСНОВА: получено своих ордеров ${orders.length}; снимок один на цикл.`);
    const result = { checked: 0, changed: 0, failed: 0 };
    const keys = new Set();
    for (const skin of skins) {
      if (this.stopped || this.shouldStop()) break;
      try {
        const query = await this.query(skin), key = strategyKey(query);
        if (keys.has(key)) throw Error("Повторяющиеся условия в списке предметов; вторая строка пропущена.");
        keys.add(key);
        const own = ownMatching(orders, query);
        if (own.length > 1) throw Error("Несколько своих ордеров с одинаковыми условиями. Требуется ручная сверка.");
        const record = this.state.strategies[key];
        if (record?.paused) { this.log(`${skin.name}: стратегия остановлена, проверьте api-state.json.`); continue; }
        const current = own[0];
        if (record?.orderId && !current && !record.pending) {
          if (trade) { record.paused = true; this.save(); }
          this.log(`${skin.name}: свой ордер исчез/исполнен; автоматически повторно не покупаю.`);
          continue;
        }
        const quantity = current ? market.remainingQuantity(current) : (record?.remaining ?? skin.quantity);
        if (!quantity) {
          if (trade) { this.state.strategies[key] = { ...record, paused: true }; this.save(); }
          this.log(`${skin.name}: заказ исполнен.`); continue;
        }
        if (current && !record && Number(current.qty) !== skin.quantity) throw Error("Количество существующего ордера не совпало со списком.");
        if (current && !record && trade) {
          this.state.strategies[key] = { orderId: String(current.id), remaining: quantity, pending: false };
          this.save();
        }
        if (record?.pending && record.stage === "creating" && !current) {
          this.log(`${skin.name}: результат предыдущего POST не подтверждён; повторная покупка заблокирована. Проверьте ордера и api-state.json.`);
          continue;
        }
        if (record?.pending && current && String(current.id) !== record.orderId) {
          if (current.price !== record.targetCents || quantity > record.remaining) throw Error("После сбоя появился неожиданный ордер; нужна сверка.");
          if (trade) { this.state.strategies[key] = { orderId: String(current.id), remaining: quantity, pending: false }; this.save(); }
        }
        const data = await this.readers.request("POST", "/api/v1/buy-orders/similar-orders?limit=100", query);
        const best = market.competitorPrice(market.arrayPayload(data), own);
        result.checked++;
        if (best === null) { this.log(`${skin.name}: конкурентов нет; цену не меняю.`); continue; }
        const target = market.candidatePrice(best, skin.minPrice);
        this.log(`${skin.name}: рынок API $${best}; свой ${current ? '$' + current.price / 100 : 'нет'}; цель $${target}; максимум $${skin.maxPrice}`);
        const overMax = Math.round(target * 100) > Math.floor(skin.maxPrice * 100);
        if (overMax && (!current || (best > skin.maxPrice * 10 && best > 1000))) continue;
        if (!overMax && current?.price === Math.round(target * 100)) {
          if (trade) { this.state.strategies[key] = { orderId: String(current.id), remaining: quantity, pending: false }; this.save(); }
          continue;
        }
        if (!trade) { this.log(`ПРОВЕРКА: ${overMax ? 'удалил бы ордер выше лимита' : 'выставил бы за $' + target}; изменений нет.`); continue; }
        // Refresh the main account immediately before writes, and compare ID/price/remaining.
        const fresh = ownMatching(await this.ownOrders(), query);
        if (fresh.length !== own.length || (current && (String(fresh[0].id) !== String(current.id) || fresh[0].price !== current.price || market.remainingQuantity(fresh[0]) !== quantity))) {
          this.log("Свой ордер изменился перед операцией; пропускаю."); continue;
        }
        const pending = { orderId: current ? String(current.id) : null, remaining: quantity,
          targetCents: Math.round(target * 100), pending: true, stage: "deleting" };
        this.state.strategies[key] = pending; this.save();
        if (current) {
          await this.trader("DELETE", `/api/v1/buy-orders/${current.id}`);
          orders = await this.ownOrders();
          if (orders.some(order => String(order.id) === String(current.id))) throw Error("Удаление не подтверждено API.");
        }
        if (overMax) {
          this.state.strategies[key] = { paused: true, reason: "Цена выше максимума" }; this.save();
          this.log("Ордер удалён: цена выше лимита. Стратегия остановлена.");
          result.changed++;
          await this.notify(`${skin.name}: ордер удалён, цена выше лимита.`); continue;
        }
        // Mark uncertain POST before sending it. A timeout must never create duplicates next cycle.
        pending.stage = "creating"; this.save();
        let createError;
        try {
          await this.trader("POST", "/api/v1/buy-orders", { ...query, max_price: pending.targetCents, quantity });
        } catch (error) { createError = error; }
        if (createError && ((createError.status >= 400 && createError.status < 500 && createError.status !== 408) ||
            (createError.rateLimited && createError.status < 300))) {
          // Explicit server rejection, unlike timeout: safe to retry after cooldown/reconciliation.
          pending.stage = "rejected"; this.save();
        }
        orders = await this.ownOrders();
        const created = ownMatching(orders, query);
        if (created.length !== 1 || created[0].price !== pending.targetCents || market.remainingQuantity(created[0]) > quantity) {
          throw createError || Error("Создание не подтверждено API; автоматический повтор заблокирован.");
        }
        this.state.strategies[key] = { orderId: String(created[0].id), remaining: market.remainingQuantity(created[0]), pending: false };
        this.save(); this.log(`Готово: ордер ${created[0].id}, $${target}, остаток ${this.state.strategies[key].remaining}.`);
        result.changed++;
        await this.notify(`${skin.name}: ордер $${target}, остаток ${this.state.strategies[key].remaining}.`);
      } catch (error) {
        if (error.code === "BOT_STOPPED") break;
        result.failed++;
        this.log(`Пропуск ${skin.name}: ${error.message}`);
        if (error.code === "READERS_DISABLED") {
          this.stopped = true;
          this.stopReason = error.message;
          break;
        }
        if (this.traderUntil > Date.now()) break;
      }
    }
    this.log(`Цикл: цен проверено ${result.checked}, изменений ${result.changed}, ошибок ${result.failed}.`);
    return result;
  }
}

async function main() {
  const root = __dirname;
  const readJson = name => {
    try { return JSON.parse(fs.readFileSync(path.join(root, name), "utf8").replace(/^\uFEFF/, "")); }
    catch { throw Error(`Не удалось прочитать ${name}. Проверьте файл и формат JSON.`); }
  };
  const config = validateConfig(readJson("config.json"));
  const skins = parseSkins(fs.readFileSync(path.join(root, "skins_links_list.txt"), "utf8"));
  if (!skins.length) throw Error("Заполните skins_links_list.txt своими предметами.");
  const stateFile = path.join(root, "api-state.json"), lockFile = path.join(root, "api.lock");
  if (fs.existsSync(lockFile)) {
    const pid = Number(fs.readFileSync(lockFile, "utf8"));
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") alive = false; }
    if (alive) throw Error("Бот уже запущен. Закройте другое окно.");
    fs.unlinkSync(lockFile);
  }
  fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" });
  const cleanup = () => { try { if (fs.readFileSync(lockFile, "utf8") === String(process.pid)) fs.unlinkSync(lockFile); } catch {} };
  process.once("exit", cleanup);
  let stop = false;
  process.once("SIGINT", () => { stop = true; console.log("Останавливаю после текущей операции..."); });
  const trade = process.argv.includes("--trade");
  try {
    const state = fs.existsSync(stateFile) ? readJson("api-state.json") : { version: 1, strategies: {} };
    const log = message => {
      const line = new Date().toISOString() + " " + message;
      console.log(line);
      fs.appendFileSync(path.join(root, "bot.log"), line + "\n");
    };
    const notify = async text => {
      if (!config.telegram?.botToken || !config.telegram?.chatId) return;
      const response = await fetch(`https://api.telegram.org/bot${config.telegram.botToken}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ chat_id: config.telegram.chatId, text }),
      });
      if (!response.ok || !(await response.json()).ok) throw Error("Telegram не подтвердил отправку.");
    };
    const bot = new ApiBot(config, { state, log, notify, save: value => atomicSave(stateFile, value), shouldStop: () => stop });
    console.log(`CSFloat Bot ${VERSION} | ${trade ? "ТОРГОВЛЯ" : "ПРОВЕРКА БЕЗ ИЗМЕНЕНИЙ"}`);
    console.log(`Папка: ${root}\nРынок: ${config.readerApiKeys.length} ключ(а) читателей. Основа: только свои ордера. Браузер не используется.`);
    do {
      try {
        const result = await bot.cycle(skins, trade);
        if (!trade && result.failed) process.exitCode = 1;
      } catch (error) { console.error(error.message); if (!trade) process.exitCode = 1; }
      if (!trade || stop || bot.stopped) break;
      const until = Date.now() + config.intervalSeconds * 1000;
      while (!stop && Date.now() < until) await new Promise(resolve => setTimeout(resolve, Math.min(1000, until - Date.now())));
    } while (!stop);
    if (bot.stopped) throw Error(bot.stopReason || "Бот остановлен из-за недоступности API.");
  } finally { cleanup(); }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { ApiBot, parseSkins, validateConfig, strategyKey, atomicSave };
