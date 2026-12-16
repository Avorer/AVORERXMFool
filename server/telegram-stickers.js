const { setTimeout: delay } = require("node:timers/promises");
const { MAX_FILE, StickerError } = require("./stickers");

const SITE = "https://xm.avorerxml.ru/";
const API = "https://api.telegram.org/";

function createTelegramStickers(store, { token = process.env.XM_TELEGRAM_BOT_TOKEN, fetchImpl = globalThis.fetch } = {}) {
  const controller = new AbortController();
  const enabled = typeof token === "string" && /^\d{5,20}:[A-Za-z0-9_-]{20,100}$/.test(token);
  let username = "", active = 0, loop = null;
  const jobs = new Set();
  const stopped = () => controller.signal.aborted;
  const signal = ms => AbortSignal.any([controller.signal, AbortSignal.timeout(ms)]);

  async function call(method, body, timeout = 15_000) {
    const response = await fetchImpl(API + "bot" + token + "/" + method, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      signal: signal(timeout), redirect: "error"
    });
    const data = await response.json();
    const retry = data.parameters?.retry_after;
    if (response.status === 429 && Number.isInteger(retry) && retry > 0 && retry <= 30) {
      await delay(retry * 1000, undefined, { signal: controller.signal });
      return telegramResult(await fetchImpl(API + "bot" + token + "/" + method, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        signal: signal(timeout), redirect: "error"
      }));
    }
    if (!response.ok || !data.ok) throw new Error("Telegram API: " + method + " HTTP " + response.status);
    return data.result;
  }
  async function telegramResult(response) {
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error("Telegram API HTTP " + response.status);
    return data.result;
  }
  const telegram = {
    getStickerSet: name => call("getStickerSet", { name }),
    async download(fileId) {
      const file = await call("getFile", { file_id: fileId });
      if (typeof file.file_path !== "string" || !/^[\w-]+(?:\/[\w-]+)*\.[a-z0-9]+$/i.test(file.file_path) ||
          file.file_size > MAX_FILE) throw new StickerError("Telegram вернул некорректный файл.");
      const response = await fetchImpl(API + "file/bot" + token + "/" + file.file_path,
        { signal: signal(25_000), redirect: "error" });
      if (!response.ok || !response.body) throw new Error("Telegram file HTTP " + response.status);
      let total = 0;
      const chunks = [];
      for await (const chunk of response.body) {
        total += chunk.byteLength;
        if (total > MAX_FILE) throw new StickerError("Файл стикера превышает допустимый размер.");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, total);
    }
  };
  const button = (text, props) => ({ text, ...props });
  const say = (chat, text, buttons) => call("sendMessage", {
    chat_id: chat, text, ...(buttons ? { reply_markup: { inline_keyboard: [buttons] } } : {})
  });
  const answer = (id, text) => call("answerCallbackQuery", { callback_query_id: id, text });
  const privateUser = (message, user) => message?.chat?.type === "private" && user?.is_bot === false &&
    Number.isSafeInteger(user.id) && user.id > 0 && message.chat.id === user.id;

  function showLogin(telegramId) {
    const url = SITE + "#telegram_link=" + store.beginLink(telegramId);
    return say(telegramId, "Войдите на сайте AXML и подтвердите привязку. Ссылка действует 5 минут.",
      [button("Войти в AXML", { url })]);
  }
  function pump() {
    while (!stopped() && active < 2) {
      const job = store.claim();
      if (!job) return;
      active++;
      const task = runJob(job).catch(() => {
        if (!stopped()) console.error("Сбой обработки задания импорта Telegram.");
      }).finally(() => {
        active--;
        jobs.delete(task);
        pump();
      });
      jobs.add(task);
    }
  }
  async function runJob(job) {
    let result;
    try {
      result = await store.importJob(job, telegram);
    } catch (error) {
      if (stopped()) return; // незавершённое задание вернётся в очередь при запуске
      store.fail(job);
      const text = error instanceof StickerError ? error.message : "Импорт не удался. Попробуйте отправить стикер ещё раз.";
      await say(job.telegram_id, text).catch(() => {});
      return;
    }
    await say(job.telegram_id, job.import_mode === "set"
      ? "Набор «" + result.title + "» добавлен в AXML. Стикеров в наборе: " + result.count + "."
      : "Стикер добавлен в AXML. Откройте «Стикеры» в меню вложений.").catch(() => {});
  }
  async function onUpdate(update) {
    const callback = update.callback_query;
    if (callback && privateUser(callback.message, callback.from)) {
      const telegramId = String(callback.from.id);
      if (callback.data === "axml_login") {
        await answer(callback.id).catch(() => {});
        await showLogin(telegramId);
        return;
      }
      const choice = /^axml:(one|set):([A-Za-z0-9_-]{16})$/.exec(callback.data || "");
      if (!choice) return;
      let notice = "Импорт поставлен в очередь.";
      try { store.enqueue(telegramId, choice[2], choice[1]); pump(); }
      catch (error) { notice = error instanceof StickerError ? error.message : "Не удалось запустить импорт."; }
      await answer(callback.id, notice);
      return;
    }
    const msg = update.message;
    if (!privateUser(msg, msg?.from)) return;
    const telegramId = String(msg.from.id), text = typeof msg.text === "string" ? msg.text.trim() : "";
    const confirmation = /^\/start(?:@[\w]+)?\s+axml_([A-Za-z0-9_-]{43})$/.exec(text);
    if (confirmation) {
      try { store.completeLink(telegramId, confirmation[1]); }
      catch (error) {
        if (!(error instanceof StickerError)) throw error;
        await say(telegramId, error.message);
        return;
      }
      await say(telegramId, "Telegram привязан к AXML. Отправьте стикер, чтобы импортировать его.");
    } else if (/^\/(?:start|help)(?:@[\w]+)?$/.test(text)) {
      await say(telegramId, "Отправьте стикер в этот чат. Для первого импорта привяжите аккаунт AXML.",
        [button("Войти в AXML", { callback_data: "axml_login" })]);
    } else if (msg.sticker) {
      let offer;
      try { offer = store.offer(telegramId, msg.sticker); }
      catch (error) {
        if (!(error instanceof StickerError)) throw error;
        await say(telegramId, error.message);
        return;
      }
      if (!offer) {
        await say(telegramId, "Привяжите аккаунт AXML и отправьте стикер повторно.",
          [button("Войти в AXML", { callback_data: "axml_login" })]);
        return;
      }
      const buttons = [button("Один стикер", { callback_data: "axml:one:" + offer.id })];
      if (offer.hasSet) buttons.push(button("Весь набор", { callback_data: "axml:set:" + offer.id }));
      await say(telegramId, "Что импортировать?", buttons);
    }
  }
  async function poll() {
    let offset, backoff = 1000, pruneAt = 0;
    store.recover();
    pump();
    while (!stopped()) {
      try {
        if (!username) {
          const bot = await call("getMe", {});
          if (!/^[A-Za-z0-9_]{5,32}$/.test(bot.username || "")) throw new Error("Telegram username unavailable");
          username = bot.username;
        }
        if (Date.now() >= pruneAt) {
          store.prune();
          pruneAt = Date.now() + 60_000;
        }
        const updates = await call("getUpdates", { offset, timeout: 25, allowed_updates: ["message", "callback_query"] }, 35_000);
        for (const update of updates) {
          if (stopped()) break;
          try { await onUpdate(update); }
          catch (error) { if (!stopped()) console.error("Не удалось обработать обновление Telegram."); }
          offset = update.update_id + 1;
        }
        backoff = 1000;
      } catch {
        if (stopped()) return;
        console.error("Telegram Bot API недоступен. Повторяем подключение.");
        await delay(backoff, undefined, { signal: controller.signal }).catch(() => {});
        backoff = Math.min(30_000, backoff * 2);
      }
    }
  }
  return {
    start() {
      if (enabled && !loop) loop = poll().catch(() => { if (!stopped()) console.error("Опрос Telegram остановлен."); });
    },
    async close() {
      controller.abort();
      await Promise.allSettled([loop, ...jobs]);
    },
    url: () => username ? "https://t.me/" + username : "",
    authorize(userId, token) {
      if (!username) throw new StickerError("Бот импорта пока недоступен.");
      return this.url() + "?start=axml_" + store.authorizeLink(userId, token);
    }
  };
}

module.exports = { createTelegramStickers };
