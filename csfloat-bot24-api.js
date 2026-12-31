"use strict";

const fs = require("node:fs");
const path = require("node:path");
const market = require("./csfloat-bot24-market");
const VERSION = "24.API.11";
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
function matchesConfiguredSkin(query, skin) {
  const name = text => String(text).replace(/^Normal\s+/i, "").replace(/★/g, "")
    .replace(/\((?:phase\s*[1-4]|ruby|sapphire|black pearl|emerald|factory new|minimal wear|field-tested|well-worn|battle-scarred)\)/gi, "")
    .replace(/\s+/g, " ").trim().toLowerCase();
  if (name(query.market_hash_name) !== name(skin.name)) return false;
  const hybrid = { min_float: skin.minFloat, max_float: skin.maxFloat };
  if (skin.paintSeeds.length) hybrid.paint_seeds = skin.paintSeeds;
  if (skin.phase) {
    if (phases[query.hybrid_properties?.paint_index] !== skin.phase) return false;
    hybrid.paint_index = query.hybrid_properties.paint_index;
  }
  return market.sameConditions(query, { market_hash_name: query.market_hash_name, hybrid_properties: hybrid });
}
function atomicSave(file, state) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(state, null, 2));
  fs.renameSync(file + ".tmp", file);
}

function formatTerminal(message, date = new Date()) {
  return `\n${date.toLocaleTimeString("ru-RU", { hour12: false })} ${message}`;
}
function createLogger(file, { write = console.log, now = () => new Date(), append = line => fs.appendFileSync(file, line + "\n") } = {}) {
  return (message, options = {}) => {
    const date = now();
    append(date.toISOString() + " " + message);
    if (!options.detail) write(formatTerminal(message, date));
  };
}

function telegramEscape(value, limit = 240) {
  return Array.from(String(value ?? "")).slice(0, limit).join("").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function formatTelegramEvent(type, data = {}) {
  const e = telegramEscape, money = value => "$" + Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const skin = data.skin;
  const item = skin ? `<b>${e(skin.name, 160)}</b>\nFloat: ${e(skin.minFloat)}–${e(skin.maxFloat)}\nПаттерны: ${skin.paintSeeds?.length ? e(skin.paintSeeds.slice(0, 6).join(", ")) + (skin.paintSeeds.length > 6 ? ` и ещё ${skin.paintSeeds.length - 6}` : "") : "любые"}\n` : "";
  const link = /^https:\/\/csfloat\.com\/item\/\d+$/.test(skin?.url || "") ? `\n<a href="${skin.url}">Открыть предмет на CSFloat ↗</a>` : "";
  const footer = `\n\n<i>CSFloat Bot · ${VERSION}</i>`;
  let text;
  switch (type) {
    case "start": text = `▶️ <b>Бот запущен</b>\n\n${data.trade ? "🟢 Торговля включена: могу создавать, менять и удалять ордера." : "🔎 Только проверка: ордера не меняю."}\n${data.phase === "placing" ? "Этап: выставление по твоему списку, затем мониторинг." : "Этап: проверяю только сохранённые ордера."}\nЧитателей API: ${data.readers}.\n\nЗдесь будут подтверждённые действия и важные события.`; break;
    case "created": text = `🟢 <b>Новый ордер выставлен</b>\n\n${item}\nЦена: <b>${money(data.price)}</b>\nОсталось купить: ${data.quantity} шт.\nОрдер: <code>${e(data.id)}</code>\n\n✅ Создание подтверждено CSFloat.${link}`; break;
    case "updated": text = `${data.price < data.oldPrice ? "📉 <b>Цена понижена</b>" : "📈 <b>Цена повышена</b>"}\n\n${item}\nБыло: ${money(data.oldPrice)}\nСтало: <b>${money(data.price)}</b>\nРазница: ${data.price < data.oldPrice ? "−" : "+"}${money(Math.abs(data.price - data.oldPrice))}\nОсталось купить: ${data.quantity} шт.\nОрдер: <code>${e(data.id)}</code>\n\n✅ Старый ордер заменён. Новая цена подтверждена.${link}`; break;
    case "deleted": text = `🗑 <b>Ордер удалён</b>\n\n${item}\nЦена ордера: ${money(data.oldPrice)}\nДля первого места нужно: ${money(data.price)}\nТвой максимум: <b>${money(skin.maxPrice)}</b>\n\nУдаление подтверждено. Новый ордер не создан: цена выше твоего предела. Эта строка остановлена.${link}`; break;
    case "balance": text = `💰 <b>Не хватает доступного баланса</b>\n\n${item}\nНовые строки больше не выставляю. Перехожу к сохранённым ордерам.${data.deleted ? "\n⚠️ Старый ордер удалён; его замена пока не выставлена и остаётся в очереди восстановления." : "\nЭтот новый ордер не выставлен."}\n\nКогда пополнишь баланс: останови бота → 2_START.cmd → пункт 2.`; break;
    case "wait": text = `⏳ <b>Пауза: ${data.main ? "управление ордерами" : "чтение цен"}</b>\n\n${data.reason === "network" ? "CSFloat не отвечает из-за ошибки соединения." : "CSFloat временно ограничил запросы (429/−20)."}\nБлижайшая попытка — через ${Math.ceil(data.delayMs / 1000)} сек. Повторный отказ может увеличить паузу.\n${skin ? `\nСейчас: <b>${e(skin.name)}</b>\n` : ""}\nЖду доступа к API. Продолжу автоматически; список не пропускаю. Повторные паузы объединяю в одно уведомление.`; break;
    case "resumed": text = `✅ <b>API снова отвечает</b>\n\nПродолжаю проверку с того же места.${skin ? `\nПредмет: <b>${e(skin.name)}</b>` : ""}`; break;
    case "review": text = `🔎 <b>Проверь ордер на CSFloat</b>\n\n${item}\n${e(data.reason)}\n\nПовторное создание заблокировано, чтобы не купить лишнее. Базу api-state.json не удаляй.${link}`; break;
    case "error": text = `⚠️ <b>Действие не подтверждено</b>\n\n${item}\n${data.deleted ? "Старый ордер УДАЛЁН. Новый ордер НЕ ПОДТВЕРЖДЁН." : "Успешное действие не подтверждено."}\n\nПроверь свои ордера и историю покупок на CSFloat. Подробности — в bot.log; config.json никому не отправляй.`; break;
    case "summary": {
      const r = data.result;
      text = `${data.trade ? "📊 <b>Итоги обхода</b>" : "🔎 <b>Проверка завершена</b>"}\n\nЦен проверено: <b>${r.checked}</b>\n🟢 Новых ордеров: <b>${r.created}</b>\n🔄 Цен изменено: <b>${r.updated}</b>\n🗑 Удалено: ${r.deleted}\n➖ Без изменений: ${r.unchanged}\n⏭ Пропущено / остановлено: ${r.skipped}\n⚠️ Ошибок: ${r.failed}\n\n${data.trade ? data.stopped ? "Обход прерван остановкой бота." : `Дальше: ${data.phase === "placing" ? "продолжу выставление с сохранённого места" : "мониторинг сохранённых ордеров"}.\nПауза между обходами: ${data.interval} сек.\nПри отсутствии действий итоги приходят раз в 15 минут.` : `Реальных изменений: <b>0</b>. Возможных действий: ${r.planned}.\nЧтобы включить торговлю: открой 2_START.cmd и выбери 1.`}`;
      break;
    }
    case "stop": text = `${data.fatal ? "🔴 <b>Бот остановлен: нужен твой ответ</b>" : "⏹ <b>Бот остановлен</b>"}\n\n${data.fatal ? "API недоступен. Проверь ключи и доступ к аккаунтам. Подробности — в bot.log." : data.trade ? "Новые проверки и изменения прекращены. Ордеры на CSFloat остаются активными." : "Проверка закончена. Ордеры не менялись."}\n\nСостояние сохранено. Для продолжения — 2_START.cmd. Базу api-state.json не удаляй.`; break;
    default: throw Error("Неизвестное событие Telegram.");
  }
  return text + footer;
}

function createTelegramSender(config, { fetchImpl = globalThis.fetch, now = Date.now, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  let queue = Promise.resolve(), nextAt = 0, blockedUntil = 0;
  return text => {
    if (!config?.botToken || !config?.chatId) return Promise.resolve();
    const send = async () => {
      if (now() < blockedUntil) throw Error("Telegram временно ограничил уведомления.");
      if (now() < nextAt) await sleep(nextAt - now());
      nextAt = now() + 3100; // Also respect the 20 messages/minute limit for groups.
      const response = await fetchImpl(`https://api.telegram.org/bot${config.botToken}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ chat_id: config.chatId, text, parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
      });
      const result = await response.json();
      if (response.status === 429 || result.error_code === 429) {
        blockedUntil = now() + Math.max(30000, (Number(result.parameters?.retry_after) || 0) * 1000);
      }
      if (!response.ok || !result.ok) throw Error("Telegram не подтвердил отправку.");
    };
    const task = queue.then(send);
    queue = task.catch(() => {});
    return task;
  };
}

function startupSummary(state) {
  if (state.version !== 1 || !state.strategies || Array.isArray(state.strategies) || typeof state.strategies !== "object") throw Error("Не удалось прочитать базу ордеров. Не удаляй api-state.json; пришли его для проверки.");
  const records = Object.values(state.strategies);
  const active = records.filter(record => !record.paused && (record.orderId || record.tracked || (record.pending && record.stage === "creating"))).length;
  const phase = state.workflow?.phase || (records.length ? "monitoring" : "placing");
  const cursor = state.workflow?.cursor || 0;
  return { active, phase, cursor, balance: state.workflow?.reason === "balance" };
}

async function selectStartupAction(state, { ask, write = console.log }) {
  const info = startupSummary(state);
  write(`\n========== CSFloat Bot ${VERSION} ==========\nСохранено для работы: ${info.active} ордер(ов).`);
  if (info.balance) write("В прошлый раз выставление остановилось из-за баланса.");
  if (info.phase === "placing") write(info.cursor ? "Выставление было прервано. Можно продолжить с сохранённого места." : "Готов к первому выставлению ордеров по твоему списку.");
  else write("Обычный запуск проверяет только сохранённые ордера.");
  if (info.phase === "monitoring" && !info.active) write("Сейчас нет ордеров для мониторинга. Чтобы попробовать выставить новые, выбери 2.");
  write(`\n1 — ${info.phase === "placing" ? info.cursor ? "Продолжить выставление с места остановки" : "Начать выставление, затем следить за ордерами" : "Продолжить работу с сохранёнными ордерами"} (Enter)\n2 — Добавить новые ордера (например, после пополнения баланса)\n3 — Только проверить, ничего не менять\n4 — Новый список: все старые ордера уже удалены, начать заново\n0 — Выйти\n\nПункты 1 и 2 включают торговлю с прежней базой. Пункт 4 сохранит копию базы и запросит подтверждение нового начала.`);
  while (true) {
    const answer = await ask("Выбери 1, 2, 3, 4 или 0 [1]: ");
    if (answer === null || answer === undefined) return "exit";
    const choice = String(answer).trim();
    if (!choice || choice === "1") return "continue";
    if (choice === "2") return "add";
    if (choice === "3") return "check";
    if (choice === "4") return "reset";
    if (choice === "0") return "exit";
    write("Введи только 1, 2, 3, 4 или 0. Enter — продолжить обычную работу.");
  }
}

function createPrompt(input = process.stdin, output = process.stdout) {
  const rl = require("node:readline").createInterface({ input, output, terminal: Boolean(input.isTTY && output.isTTY) });
  const lines = rl[Symbol.asyncIterator]();
  rl.on("SIGINT", () => rl.close());
  return { ask: async text => { output.write(text); const line = await lines.next(); return line.done ? null : line.value; }, close: () => rl.close() };
}

function prepareAdditionalOrders(state) {
  state.workflow = { phase: "placing", cursor: 0 };
  for (const [key, record] of Object.entries(state.strategies || {})) {
    if (record.paused && record.reason === "Не выставлен: лимит баланса") delete state.strategies[key];
  }
}

async function resetForNewList(bot, root, { ask, write = console.log, backup = require("./bot24-update").backupState }) {
  const openOrders = async () => (await bot.ownOrders()).filter(order => market.remainingQuantity(order) > 0);
  const orders = await openOrders();
  if (orders.length) { write(`Начать заново нельзя: на CSFloat ещё ${orders.length} открытых ордеров. База сохранена. Продолжи работу через пункт 1 или 2.`); return false; }
  write("Открытых ордеров на CSFloat нет. Старую базу сохраню в .updates/state-backups. Новый список начнётся с первой строки.\nЕсли ранее были покупки, новый запуск может купить такие же предметы снова. Проверь историю сделок перед подтверждением.");
  const answer = await ask("Начать торговлю заново по новому списку? Введи ДА; Enter — отмена: ");
  if (String(answer ?? "").trim().toLowerCase() !== "да" || bot.shouldStop()) { write("Новое начало отменено. База сохранена."); return false; }
  if ((await openOrders()).length) { write("На аккаунте появились открытые ордера. Новое начало отменено; база сохранена."); return false; }
  if (bot.shouldStop()) { write("Новое начало отменено. База сохранена."); return false; }
  const previous = bot.state;
  const copy = backup(root, previous);
  bot.state = { version: 1, strategies: {}, workflow: { phase: "placing", cursor: 0 } };
  try { bot.save(); } catch (error) { bot.state = previous; throw error; }
  bot.listings.clear();
  write(`База для нового списка подготовлена. Копия прежней базы: ${copy}\nНачинаю выставление по новому списку.`);
  return true;
}

class ApiBot {
  constructor(config, { transport = market.requestJson, log = console.log, state = { version: 1, strategies: {} }, save = () => {}, shouldStop = () => false, notify = async () => {}, readerOptions = {}, now = Date.now } = {}) {
    this.config = validateConfig(config);
    this.transport = transport;
    this.log = log;
    this.state = state;
    if (state.version !== 1 || !state.strategies || Array.isArray(state.strategies)) throw Error("Неверный формат api-state.json. Не удаляйте файл; проверьте его копию.");
    this.save = () => save(this.state);
    this.shouldStop = shouldStop;
    this.now = now;
    this.telegramTimes = new Map();
    this.telegramPending = new Set();
    this.notify = async message => { try { await notify(message); } catch { this.log("Telegram: уведомление не доставлено. Проверь botToken, chatId и доступ бота к чату; работа с ордерами продолжается."); } };
    this.readers = new market.ReaderPool(this.config.readerApiKeys, transport, (message, event) => {
      this.log(message, { detail: true });
      if (event?.kind === "wait") {
        const reason = event.reason === "rate-limit" ? "CSFloat ограничил запросы (429/-20)" :
          event.reason === "network" ? "Ошибка соединения с CSFloat" : "Соблюдаю интервал запросов";
        const time = new Date(Date.now() + event.delayMs).toLocaleTimeString("ru-RU", { hour12: false });
        this.say("ОЖИДАНИЕ API", `${reason}. Повтор через ${Math.ceil(event.delayMs / 1000)} сек, примерно в ${time}.\n  Жду доступа к API, не цены. Этот предмет остаётся в очереди. Ctrl+C — остановить.`);
      } else if (event?.kind === "resumed") this.say("ПРОДОЛЖАЮ", "Ответ API получен. Продолжаю проверку этого предмета.");
      this.readerNotice(event);
    }, {
      intervalMs: this.config.readerIntervalSeconds * 1000, ...readerOptions, shouldStop: () => this.shouldStop() || this.stopped,
    });
    this.listings = new Map();
    this.traderUntil = 0;
    this.stopped = false;
    this.shouldStop = shouldStop;
  }

  notice(type, data = {}, key, cooldownMs = 15 * 60 * 1000) {
    if (key && this.telegramTimes.has(key) && this.now() - this.telegramTimes.get(key) < cooldownMs) return Promise.resolve();
    if (key) this.telegramTimes.set(key, this.now());
    const task = this.notify(formatTelegramEvent(type, data));
    this.telegramPending.add(task);
    task.finally(() => this.telegramPending.delete(task));
    return task;
  }

  readerNotice(event) {
    if (event?.kind === "wait" && event.reason !== "pacing") {
      if (!this.readerWaiting) {
        this.readerWaiting = true;
        this.readerAlerted = this.readerAlertAt === undefined || this.now() - this.readerAlertAt >= 5 * 60 * 1000;
        if (this.readerAlerted) {
          this.readerAlertAt = this.now();
          void this.notice("wait", { ...event, skin: this.currentSkin });
        }
      }
    } else if (event?.kind === "resumed" && this.readerWaiting) {
      this.readerWaiting = false;
      if (this.readerAlerted) void this.notice("resumed", { skin: this.currentSkin });
      this.readerAlerted = false;
    }
  }

  async flushNotices() { await Promise.all([...this.telegramPending]); }

  say(status, text) {
    this.log(`[${status}] ${this.context ? this.context + "\n  " : ""}${text}`);
  }

  async trader(method, route, body) {
    if (this.traderUntil > Date.now()) throw Error("Основной API-аккаунт ожидает окончания паузы.");
    this.log(`API ОСНОВА: ${method} ${route}`, { detail: true });
    try { return await this.transport(this.config.traderApiKey, method, route, body); }
    catch (error) {
      if (error.rateLimited || market.isRateLimit(error.message)) {
        this.traderUntil = Date.now() + Math.max(30000, error.retryMs || 0);
        this.say("ОЖИДАНИЕ API ОСНОВЫ", `CSFloat ограничил запросы управления ордерами. Пауза ${Math.ceil((this.traderUntil - Date.now()) / 1000)} сек; результат создания проверяется отдельно.`);
        void this.notice("wait", { main: true, delayMs: this.traderUntil - Date.now(), skin: this.currentSkin }, "main-wait");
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

  async marketPrice(skin, query, orders) {
    const limit = 100;
    const similar = market.arrayPayload(await this.readers.request("POST", `/api/v1/buy-orders/similar-orders?limit=${limit}`, query));
    if (similar.length >= limit) throw Error("Ответ similar-orders достиг лимита; полнота конкурентов не подтверждена. Ордер сохранён.");
    const own = ownMatching(orders, query);
    const prices = [market.competitorPrice(similar, own)];
    const id = skin.url.match(/\/item\/(\d+)/)[1];
    // Monitoring still visits only saved entries. Fetch their reference item
    // once per process, never rescan the unplaced rows or use the trader key.
    if (!this.listings.has(id)) await this.query(skin);
    const item = this.listings.get(id);
    if (!market.itemSatisfies(item, query)) {
      this.log(`${skin.name}: дополнительная проверка по предмету недоступна: его float/паттерн/фаза не подтверждены внутри заданных условий.`, { detail: true });
      // A partial book must not lower an existing price or create a new order.
      throw Error("Предмет по ссылке не подтверждён внутри заданных условий. Для сравнения конкурентов укажи подходящую ссылку; ордер сохранён.");
    }
    const listing = market.arrayPayload(await this.readers.request("GET", `/api/v1/listings/${id}/buy-orders?limit=${limit}`));
    if (listing.length >= limit) throw Error("Список ордеров предмета достиг лимита; полнота конкурентов не подтверждена. Ордер сохранён.");
    const compatible = listing.filter(row => market.itemSatisfies(item, row));
    const compatibleOwn = orders.filter(row => market.itemSatisfies(item, row));
    prices.push(market.competitorPrice(compatible, compatibleOwn));
    this.log(`${skin.name}: сравнение API similar=${prices[0] ?? "нет"}; предмет float=${item.float_value}: ${prices[1] ?? "нет"}. Условия своего ордера не объединяются.`, { detail: true });
    // The two ladders can contain the same orders. Never add their quantities.
    const available = prices.filter(price => price !== null);
    return available.length ? Math.max(...available) : null;
  }

  async cycle(skins, trade = false) {
    this.context = "";
    this.currentSkin = null;
    const phase = this.state.workflow?.phase || (Object.keys(this.state.strategies).length ? "monitoring" : "placing");
    if (trade && !this.state.workflow) { this.state.workflow = { phase, cursor: 0 }; this.save(); }
    let entries;
    if (phase === "monitoring") {
      entries = [];
      for (const [key, record] of Object.entries(this.state.strategies)) {
        if (record.paused || (!record.orderId && !record.tracked && !(record.pending && record.stage === "creating"))) continue;
        let query;
        try { query = record.query || JSON.parse(key); } catch { this.say("НУЖНА СВЕРКА", "Не удалось прочитать условия сохранённого ордера."); continue; }
        const matching = skins.map((skin, index) => ({ skin, index })).filter(entry => matchesConfiguredSkin(query, entry.skin));
        if (!matching.length) continue;
        if (matching.some(entry => entry.skin.minPrice !== matching[0].skin.minPrice || entry.skin.maxPrice !== matching[0].skin.maxPrice || entry.skin.quantity !== matching[0].skin.quantity)) {
          this.say("НУЖНА СВЕРКА", "У одинаковых сохранённых условий разные цены/количество в списке. Ордер пропущен."); continue;
        }
        entries.push({ ...matching[0], query });
      }
    } else {
      const signature = JSON.stringify(skins);
      if (trade && this.state.workflow.listSignature !== signature) {
        this.state.workflow.cursor = 0; this.state.workflow.listSignature = signature; this.save();
      }
      entries = skins.map((skin, index) => ({ skin, index })).slice(trade ? this.state.workflow.cursor || 0 : 0);
    }
    this.say("НАЧАЛО ОБХОДА", `${phase === "monitoring" ? "МОНИТОРИНГ СОХРАНЁННЫХ ОРДЕРОВ" : "ПЕРВИЧНОЕ ВЫСТАВЛЕНИЕ"}: ${entries.length} строк из ${skins.length}. ${trade ? "ТОРГОВЛЯ: ордера могут изменяться" : "ПРОВЕРКА: ордера не изменяются"}.`);
    // One paginated account snapshot per cycle, not per item. Fresh snapshots only around writes.
    let orders = await this.ownOrders();
    this.log(`API ОСНОВА: получено своих ордеров ${orders.length}; снимок один на цикл.`, { detail: true });
    const result = { checked: 0, changed: 0, failed: 0, created: 0, updated: 0, deleted: 0, unchanged: 0, skipped: 0, planned: 0 };
    const keys = new Set();
    let position = 0;
    for (const entry of entries) {
      const { skin } = entry;
      this.currentSkin = skin;
      position++;
      if (this.stopped || this.shouldStop()) break;
      const seeds = skin.paintSeeds.length ? skin.paintSeeds.slice(0, 3).join(",") + (skin.paintSeeds.length > 3 ? ` +${skin.paintSeeds.length - 3}` : "") : "любые";
      this.context = `[${position}/${entries.length}] ${skin.name} | float ${skin.minFloat}–${skin.maxFloat} | паттерны ${seeds}`;
      let deletedForReplacement = false;
      let advance = true;
      try {
        const query = entry.query || await this.query(skin), key = strategyKey(query);
        if (keys.has(key)) throw Error("Повторяющиеся условия в списке предметов; вторая строка пропущена.");
        keys.add(key);
        const own = ownMatching(orders, query);
        if (own.length > 1) throw Error("Несколько своих ордеров с одинаковыми условиями. Требуется ручная сверка.");
        const record = this.state.strategies[key];
        if (record?.paused) { result.skipped++; this.say("СТРОКА ОСТАНОВЛЕНА", `${record.reason || "Требуется сверка ордера"}. Новых действий по этой строке нет; смотри api-state.json.`); continue; }
        const current = own[0];
        if (record?.orderId && !current && !record.pending) {
          if (trade) { record.paused = true; this.save(); }
          result.skipped++; this.say("ПРОПУЩЕН", "Свой ордер исчез или исполнен. Повторное создание заблокировано до сверки.");
          await this.notice("review", { skin, reason: "Сохранённый ордер больше не найден. Он мог исполниться или быть удалён вручную." }, "review:" + key);
          continue;
        }
        const quantity = current ? market.remainingQuantity(current) : (record?.remaining ?? skin.quantity);
        if (!quantity) {
          if (trade) { this.state.strategies[key] = { ...record, paused: true }; this.save(); }
          result.skipped++; this.say("ИСПОЛНЕН", "Остаток ордера — 0. Новый ордер не создаю."); continue;
        }
        if (current && !record && Number(current.qty) !== skin.quantity) throw Error("Количество существующего ордера не совпало со списком.");
        if (current && !record && trade) {
          this.state.strategies[key] = { orderId: String(current.id), remaining: quantity, pending: false, query };
          this.save();
        }
        if (record?.pending && record.stage === "creating" && !current) {
          result.skipped++; this.say("НУЖНА СВЕРКА", "Предыдущее создание не подтверждено. Повтор заблокирован; проверь ордера на CSFloat и api-state.json.");
          await this.notice("review", { skin, reason: "Предыдущая попытка создания не подтверждена. Сначала нужно сверить открытые ордера и покупки." }, "review:" + key);
          continue;
        }
        if (record?.pending && current && String(current.id) !== record.orderId) {
          if (current.price !== record.targetCents || quantity > record.remaining) throw Error("После сбоя появился неожиданный ордер; нужна сверка.");
          if (trade) { this.state.strategies[key] = { orderId: String(current.id), remaining: quantity, pending: false }; this.save(); }
        }
        const best = await this.marketPrice(skin, query, orders);
        result.checked++;
        if (best === null) { result.unchanged++; this.say("БЕЗ ИЗМЕНЕНИЙ", `Конкурентов нет. ${current ? 'Твой ордер $' + current.price / 100 + ' сохранён.' : 'Новый ордер не создаю.'}`); continue; }
        const target = market.candidatePrice(best, skin.minPrice);
        this.log(`${skin.name}: рынок API $${best}; свой ${current ? '$' + current.price / 100 : 'нет'}; цель $${target}; максимум $${skin.maxPrice}`, { detail: true });
        const overMax = Math.round(target * 100) > Math.floor(skin.maxPrice * 100);
        if (overMax && (!current || (best > skin.maxPrice * 10 && best > 1000))) {
          result.skipped++; this.say("ПРОПУЩЕН", `Конкурент $${best}; нужна цена $${target}, твой максимум $${skin.maxPrice}. ${current ? "Рыночная цена подозрительна; существующий ордер сохранён." : "Новый ордер НЕ создан."}`); continue;
        }
        if (!overMax && current?.price === Math.round(target * 100)) {
          if (trade) { this.state.strategies[key] = { orderId: String(current.id), remaining: quantity, pending: false }; this.save(); }
          result.unchanged++; this.say("БЕЗ ИЗМЕНЕНИЙ", `Твой ордер $${current.price / 100} уже соответствует цели. Конкурент $${best}; максимум $${skin.maxPrice}.`);
          continue;
        }
        if (!trade) {
          result.planned++;
          this.say("ТОЛЬКО ПРОВЕРКА", `${overMax ? 'Удалил бы существующий ордер: цель $' + target + ' выше максимума $' + skin.maxPrice : current ? 'Изменил бы цену $' + current.price / 100 + ' → $' + target : 'Создал бы НОВЫЙ ордер за $' + target}. Ничего не изменено. Для торговли — 2_START.cmd.`);
          continue;
        }
        // Refresh the main account immediately before writes, and compare ID/price/remaining.
        const fresh = ownMatching(await this.ownOrders(), query);
        if (fresh.length !== own.length || (current && (String(fresh[0].id) !== String(current.id) || fresh[0].price !== current.price || market.remainingQuantity(fresh[0]) !== quantity))) {
          result.skipped++; this.say("ПРОПУЩЕН", "Свой ордер изменился перед операцией. Действие отменено."); continue;
        }
        const pending = { orderId: current ? String(current.id) : null, remaining: quantity,
          targetCents: Math.round(target * 100), pending: true, stage: "deleting", tracked: Boolean(current || record?.orderId || record?.tracked), query };
        this.state.strategies[key] = pending; this.save();
        this.say("В РАБОТЕ", overMax ? `Удаляю ордер $${current.price / 100}: цель $${target} выше максимума $${skin.maxPrice}.` : current ? `Заменяю существующий ордер: $${current.price / 100} → $${target}. Жду подтверждения.` : `Создаю НОВЫЙ ордер за $${target}. Жду подтверждения.`);
        if (current) {
          await this.trader("DELETE", `/api/v1/buy-orders/${current.id}`);
          orders = await this.ownOrders();
          if (orders.some(order => String(order.id) === String(current.id))) throw Error("Удаление не подтверждено API.");
          deletedForReplacement = true;
        }
        if (overMax) {
          this.state.strategies[key] = { paused: true, reason: "Цена выше максимума" }; this.save();
          this.say("УДАЛЁН", `Удаление ордера $${current.price / 100} подтверждено. Цель $${target} выше максимума $${skin.maxPrice}. Эта строка остановлена; новый ордер НЕ создан.`);
          result.changed++; result.deleted++;
          await this.notice("deleted", { skin, oldPrice: current.price / 100, price: target }); continue;
        }
        // Mark uncertain POST before sending it. A timeout must never create duplicates next cycle.
        pending.stage = "creating"; this.save();
        let createError;
        try {
          await this.trader("POST", "/api/v1/buy-orders", { ...query, max_price: pending.targetCents, quantity });
        } catch (error) { createError = error; }
        if (createError && ((createError.status >= 400 && createError.status < 500 && createError.status !== 408) ||
            (createError.rateLimited && createError.status < 300) || createError.balanceLimited)) {
          // Explicit server rejection, unlike timeout: safe to retry after cooldown/reconciliation.
          pending.stage = "rejected"; this.save();
        }
        if (createError && (createError.balanceLimited || market.isBalanceError(createError.message))) {
          this.state.workflow = { ...this.state.workflow, phase: "monitoring", reason: "balance" };
          if (!current && !record?.orderId && !record?.tracked) {
            this.state.strategies[key] = { paused: true, reason: "Не выставлен: лимит баланса" };
          }
          this.save();
          createError.balanceLimited = true;
          throw createError;
        }
        orders = await this.ownOrders();
        const created = ownMatching(orders, query);
        if (created.length !== 1 || created[0].price !== pending.targetCents || market.remainingQuantity(created[0]) > quantity) {
          throw createError || Error("Создание не подтверждено API; автоматический повтор заблокирован.");
        }
        this.state.strategies[key] = { orderId: String(created[0].id), remaining: market.remainingQuantity(created[0]), pending: false, query };
        this.save();
        if (current) { result.updated++; this.say("ЦЕНА ИЗМЕНЕНА", `$${current.price / 100} → $${target}. Старый ордер удалён, заменяющий подтверждён API.\n  ID ${created[0].id}; остаток ${this.state.strategies[key].remaining}.`); }
        else { result.created++; this.say("СОЗДАН НОВЫЙ ОРДЕР", `$${target}; остаток ${this.state.strategies[key].remaining}. Создание подтверждено API.\n  ID ${created[0].id}.`); }
        result.changed++;
        await this.notice(current ? "updated" : "created", { skin, oldPrice: current?.price / 100, price: target, quantity: this.state.strategies[key].remaining, id: created[0].id });
      } catch (error) {
        if (error.code === "BOT_STOPPED") { advance = false; break; }
        result.failed++;
        if (!error.balanceLimited) this.say("ОШИБКА", `${error.message}\n  ${deletedForReplacement ? "Старый ордер УДАЛЁН. Новый ордер НЕ ПОДТВЕРЖДЁН." : "Успешное действие по этой строке не подтверждено."} Подробности: bot.log.`);
        if (!error.balanceLimited) await this.notice("error", { skin, deleted: deletedForReplacement }, deletedForReplacement ? "replacement-error" : "item-error", 5 * 60 * 1000);
        if (error.code === "READERS_DISABLED") {
          advance = false;
          this.stopped = true;
          this.stopReason = error.message;
          break;
        }
        if (error.balanceLimited) {
          this.say("ЛИМИТ БАЛАНСА", `Новые строки больше не выставляю. Дальше — только сохранённые подтверждённые ордера и незавершённые замены.${deletedForReplacement ? " Старый ордер удалён; его замена остаётся в очереди восстановления." : " Эта новая строка не выставлена."}`);
          await this.notice("balance", { skin, deleted: deletedForReplacement }, "balance");
          if (phase === "placing") break;
        }
        if (this.traderUntil > Date.now()) { advance = false; break; }
      } finally {
        if (trade && phase === "placing" && advance) {
          this.state.workflow.cursor = entry.index + 1;
          this.save();
        }
      }
    }
    if (trade && phase === "placing" && this.state.workflow.phase === "placing" && this.state.workflow.cursor >= skins.length) {
      this.state.workflow.phase = "monitoring"; this.save();
      this.say("ВЫСТАВЛЕНИЕ ЗАВЕРШЕНО", "Следующий обход — только сохранённые ордера. Невыставленные строки повторно не проверяются.");
    }
    this.context = "";
    this.currentSkin = null;
    this.say("ИТОГ ОБХОДА", `Цен проверено: ${result.checked}\n  НОВЫХ ордеров: ${result.created} | Цен изменено: ${result.updated} | Удалено: ${result.deleted}\n  Без изменений: ${result.unchanged} | Пропущено/остановлено: ${result.skipped} | Ошибок: ${result.failed}${trade ? "" : '\n  Это была ПРОВЕРКА. Возможных действий: ' + result.planned + '; реальных изменений: 0.'}`);
    const nextPhase = this.state.workflow?.phase || phase;
    await this.notice("summary", { result, trade, phase: nextPhase, interval: this.config.intervalSeconds, stopped: this.stopped || this.shouldStop() },
      "summary:" + nextPhase, !trade || result.changed ? 0 : 15 * 60 * 1000);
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
  let trade = process.argv.includes("--trade");
  let prompt;
  try {
    try { require("./bot24-update").maintainService(root, { log: console.log }); }
    catch { console.log("Служебные папки пока не удалось привести в порядок. Работа бота продолжится."); }
    const state = fs.existsSync(stateFile) ? readJson("api-state.json") : { version: 1, strategies: {} };
    let addOrders = process.argv.includes("--add-orders") && (trade || process.argv.includes("--menu"));
    let resetRequested = false;
    if (process.argv.includes("--menu") && !addOrders) {
      prompt = createPrompt();
      const action = await selectStartupAction(state, { ask: prompt.ask });
      if (action === "exit" || stop) { console.log("Бот не запущен. До встречи!"); return; }
      trade = action !== "check";
      addOrders = action === "add";
      resetRequested = action === "reset";
    }
    if (addOrders) {
      startupSummary(state);
      trade = true;
      prepareAdditionalOrders(state);
      atomicSave(stateFile, state);
    }
    const log = createLogger(path.join(root, "bot.log"));
    const notify = createTelegramSender(config.telegram);
    const bot = new ApiBot(config, { state, log, notify, save: value => atomicSave(stateFile, value), shouldStop: () => stop });
    if (resetRequested && !await resetForNewList(bot, root, { ask: prompt.ask })) return;
    prompt?.close();
    console.log(`\n========== CSFloat Bot ${VERSION} ==========\n${trade ? "ТОРГОВЛЯ ВКЛЮЧЕНА: создание, замена и удаление ордеров" : "ТОЛЬКО ПРОВЕРКА: ордера не изменяются"}\n`);
    console.log(`Папка: ${root}\nРынок: ${config.readerApiKeys.length} ключ(а) читателей. Основа: только свои ордера. Браузер не используется.`);
    await bot.notice("start", { trade, phase: startupSummary(bot.state).phase, readers: config.readerApiKeys.length });
    try { do {
      try {
        const result = await bot.cycle(skins, trade);
        if (!trade && result.failed) process.exitCode = 1;
      } catch (error) {
        console.error(error.message);
        await bot.notice("error", {}, "cycle-error", 5 * 60 * 1000);
        if (!trade) process.exitCode = 1;
      }
      if (!trade || stop || bot.stopped) break;
      const until = Date.now() + config.intervalSeconds * 1000;
      log(`[ПАУЗА МЕЖДУ ОБХОДАМИ] ${config.intervalSeconds} сек. Затем ${bot.state.workflow?.phase === "placing" ? "продолжу первичное выставление с сохранённой позиции" : "проверю только сохранённые ордера"}.`);
      while (!stop && Date.now() < until) await new Promise(resolve => setTimeout(resolve, Math.min(1000, until - Date.now())));
    } while (!stop);
    if (bot.stopped) throw Error(bot.stopReason || "Бот остановлен из-за недоступности API.");
    } finally {
      await bot.notice("stop", { trade, fatal: bot.stopped });
      await bot.flushNotices();
    }
  } finally { prompt?.close(); cleanup(); }
}

if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { ApiBot, parseSkins, validateConfig, strategyKey, atomicSave, formatTerminal, createLogger, startupSummary, selectStartupAction, createPrompt, prepareAdditionalOrders, resetForNewList, formatTelegramEvent, createTelegramSender };
