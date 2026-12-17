const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { gzipSync } = require("node:zlib");
const { WebSocket } = require("ws");
const { createServer } = require("./server");
const { openDb, hashPassword } = require("./db");
const { createStickerStore } = require("./stickers");

const ORIGIN = "https://xm.avorerxml.ru";
const TELEGRAM = 521_000_123_456;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0Z8AAAAASUVORK5CYII=", "base64");
const ANIMATION = { v: "5.7.4", fr: 30, ip: 0, op: 30, w: 512, h: 512, layers: [] };
const STATIC = { file_id: "static", file_unique_id: "unique_static", set_name: "TestPack", width: 1, height: 1, emoji: "😺" };
const EXTRA = { file_id: "extra", file_unique_id: "unique_extra", set_name: "TestPack", width: 1, height: 1, emoji: "😸" };
const ANIMATED = { file_id: "moving", file_unique_id: "unique_moving", width: 512, height: 512, is_animated: true };

function fakeTelegram() {
  const updates = [], messages = [], edits = [];
  let updateId = 0, stickerPack = [STATIC, ANIMATED];
  return {
    messages, edits,
    setStickerPack(stickers) { stickerPack = stickers; },
    add: update => updates.push({ ...update, update_id: ++updateId }),
    async fetchImpl(url, options) {
      const method = url.split("/").pop();
      const response = result => Response.json({ ok: true, result });
      if (method === "static.png") return new Response(PNG);
      if (method === "moving.tgs") return new Response(gzipSync(JSON.stringify(ANIMATION)));
      const body = JSON.parse(options.body);
      if (method === "getUpdates") {
        await delay(12, undefined, { signal: options.signal });
        return response(updates.filter(update => update.update_id >= (body.offset || 0)));
      }
      if (method === "getMe") return response({ username: "test_stickers_bot" });
      if (method === "answerCallbackQuery") return response(true);
      if (method === "sendMessage") { messages.push(body); return response({ message_id: messages.length }); }
      if (method === "editMessageText" || method === "editMessageReplyMarkup") { edits.push({ method, ...body }); return response(true); }
      if (method === "getStickerSet") return response({ name: "TestPack", title: "Тестовый набор", sticker_type: "regular", stickers: stickerPack });
      if (method === "getFile") return response({ file_path: body.file_id === "moving" ? "stickers/moving.tgs" : "stickers/static.png" });
      throw new Error("Неожиданный метод " + method);
    }
  };
}
function telegramUser(id) { return { id, is_bot: false }; }
function privateMessage(id, props = {}) {
  return { chat: { id, type: "private" }, from: telegramUser(id), ...props };
}
async function eventually(fn) {
  for (let i = 0; i < 150; i++) {
    const result = await fn();
    if (result) return result;
    await delay(20);
  }
  assert.fail("Ожидаемое событие не произошло");
}
async function client(url, login) {
  const ws = new WebSocket(url, { origin: ORIGIN });
  const pending = new Map(), events = [];
  let rid = 0;
  ws.on("message", bytes => {
    const msg = JSON.parse(bytes);
    if (msg.type === "reply") { pending.get(msg.rid)(msg); pending.delete(msg.rid); }
    else events.push(msg);
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  function req(type, data) {
    return new Promise(resolve => {
      pending.set(++rid, resolve);
      ws.send(JSON.stringify({ type, ...data, rid }));
    });
  }
  const auth = await req("login", { login, password: "password-" + login });
  assert.equal(auth.ok, true, auth.error);
  return { token: auth.token, req, events };
}

test("бот привязывает только исходный Telegram и импортирует стикеры в личную библиотеку", { timeout: 15_000 }, async t => {
  const db = openDb(":memory:"), tg = fakeTelegram();
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-"));
  for (const login of ["alice", "bob", "carol"]) {
    db.prepare("INSERT INTO users (login,password,created_at) VALUES (?,?,?)")
      .run(login, await hashPassword("password-" + login), Date.now());
  }
  const app = createServer({ db, mediaDir, allowedOrigins: [ORIGIN],
    telegramOptions: { token: "123456789:fake_fake_fake_fake_fake_fake_fake", fetchImpl: tg.fetchImpl } });
  t.after(async () => { await app.close(); db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const address = "127.0.0.1:" + app.server.address().port;
  const [alice, bob, carol] = await Promise.all(["alice", "bob", "carol"].map(login => client("ws://" + address + "/ws", login)));
  const callback = (data, messageId = 1) => tg.add({ callback_query: { id: data, data, from: telegramUser(TELEGRAM), message: privateMessage(TELEGRAM, { message_id: messageId }) } });
  const status = await eventually(async () => { const result = await alice.req("telegramStickerStatus"); return result.botUrl && result; });
  assert.equal(status.botUrl, "https://t.me/test_stickers_bot");
  assert.equal(status.linked, false);

  tg.add({ message: privateMessage(TELEGRAM, { text: "/start" }) });
  const welcome = await eventually(() => tg.messages.find(m => m.text.startsWith("Привет! Я бот импорта стикеров")));
  assert.equal(welcome.text.split("\n\n")[0], "Привет! Я бот импорта стикеров AVORERXML.");
  assert.match(welcome.text, /• Импортировать стикерпаки из Telegram в вашу личную библиотеку AXML\.\n• Импортировать отдельные стикеры\./);
  assert.match(welcome.text, /Как пользоваться: привяжите аккаунт AXML, затем отправьте мне стикер и выберите вариант импорта\. Для целого набора у стикера должна быть информация о наборе\./);
  assert.equal(welcome.reply_markup.inline_keyboard[0][0].callback_data, "axml_login");
  callback("axml_login");
  const offer = await eventually(() => tg.messages.find(m => m.reply_markup?.inline_keyboard[0][0].url));
  const link = new URL(offer.reply_markup.inline_keyboard[0][0].url);
  assert.equal(link.origin, ORIGIN);
  const linkToken = link.hash.split("=")[1];
  const authorization = await alice.req("telegramStickerAuthorize", { linkToken });
  assert.equal(authorization.ok, true, authorization.error);
  assert.equal((await bob.req("telegramStickerAuthorize", { linkToken })).ok, false);
  const start = new URL(authorization.confirmUrl).searchParams.get("start");
  tg.add({ message: privateMessage(TELEGRAM + 1, { text: "/start " + start }) });
  await eventually(() => tg.messages.find(m => m.chat_id === String(TELEGRAM + 1)));
  assert.equal((await alice.req("telegramStickerStatus")).linked, false);
  tg.add({ message: privateMessage(TELEGRAM, { text: "/start " + start }) });
  await eventually(async () => (await alice.req("telegramStickerStatus")).linked);
  const authEdit = await eventually(() => tg.edits.find(m => m.text?.includes("Авторизация выполнена")));
  assert.equal(authEdit.chat_id, String(TELEGRAM));
  assert.equal(authEdit.reply_markup, undefined);
  tg.add({ message: privateMessage(TELEGRAM, { text: "/start" }) });
  const linkedWelcome = await eventually(() => tg.messages.find(m => m.text.startsWith("Привет! Я бот импорта стикеров") && m.text.includes("Авторизация выполнена")));
  assert.equal(linkedWelcome.reply_markup, undefined);

  async function importMode(mode, index) {
    const messageStart = tg.messages.length;
    tg.add({ message: privateMessage(TELEGRAM, { sticker: STATIC }) });
    const choices = await eventually(() => tg.messages.slice(messageStart).find(m =>
      m.reply_markup?.inline_keyboard?.[0]?.some(b => b.callback_data?.startsWith("axml:" + mode + ":"))));
    if (mode === "set") {
      assert.match(choices.text, /Этот стикер уже есть в библиотеке/);
      assert.equal(choices.reply_markup.inline_keyboard[0].length, 1);
    }
    callback(choices.reply_markup.inline_keyboard[0].find(b => b.callback_data.startsWith("axml:" + mode + ":")).callback_data,
      tg.messages.indexOf(choices) + 1);
    const queuedEdit = await eventually(() => tg.edits.find(m => m.text === "⏳ Импорт поставлен в очередь."));
    assert.equal(queuedEdit.reply_markup, undefined);
    tg.edits.splice(tg.edits.indexOf(queuedEdit), 1);
    await eventually(() => db.prepare("SELECT COUNT(*) AS n FROM sticker_import_jobs WHERE status='succeeded'").get().n === index + 1);
  }
  await importMode("one", 0);
  await importMode("set", 1);
  tg.add({ message: privateMessage(TELEGRAM, { sticker: STATIC }) });
  const duplicateOffer = await eventually(() => tg.messages.find(m =>
    m.text?.startsWith("Набор «Тестовый набор» уже добавлен в вашу библиотеку AXML.")));
  assert.equal(duplicateOffer.reply_markup.inline_keyboard[0][0].text, "Обновить стикерпак");
  assert.ok(duplicateOffer.reply_markup.inline_keyboard[0][0].callback_data.startsWith("axml:update:"));
  assert.equal(tg.messages.filter(m => m.reply_markup?.inline_keyboard?.[0]?.some(b => b.callback_data?.startsWith("axml:"))).length, 3);
  const sets = (await alice.req("stickerLibrary")).items;
  assert.deepEqual(sets.map(set => set.title), ["Отдельные стикеры", "Тестовый набор"]);
  const entries = (await alice.req("stickerLibrary", { setId: sets[1].id })).items;
  assert.deepEqual(entries.map(s => s.format), ["png", "tgs"]);
  assert.equal(entries[0].id, (await alice.req("stickerLibrary", { setId: sets[0].id })).items[0].id);
  assert.deepEqual((await bob.req("stickerLibrary", { setId: sets[1].id })).items, []);

  const chat = (await alice.req("openDm", { login: "bob" })).chat;
  const headers = user => ({ Authorization: "Bearer " + user.token, Origin: ORIGIN });
  const file = item => "http://" + address + "/media/sticker/" + item.id;
  assert.equal((await fetch(file(entries[0]))).status, 401);
  assert.equal((await fetch(file(entries[0]), { headers: headers(bob) })).status, 404);
  assert.equal((await bob.req("send", { chatId: chat.id, stickerId: entries[0].id })).code, "sticker_not_found");
  const sent = await alice.req("send", { chatId: chat.id, stickerId: entries[1].id });
  assert.equal(sent.message.sticker.id, entries[1].id);
  await eventually(() => bob.events.find(event => event.type === "message" && event.message.id === sent.message.id));
  const sticker = await fetch(file(entries[1]), { headers: headers(bob) });
  assert.equal(sticker.headers.get("content-type"), "application/json");
  assert.deepEqual(await sticker.json(), ANIMATION);
  assert.equal((await fetch(file(entries[1]), { headers: headers(carol) })).status, 404);
  const quoted = await bob.req("send", { chatId: chat.id, text: "Ответ", replyTo: sent.message.id });
  assert.equal(quoted.message.replyTo.mediaType, "sticker");
  const other = (await bob.req("openDm", { login: "carol" })).chat;
  const forwarded = await bob.req("forwardMessages", { sourceChatId: chat.id, targetChatId: other.id, messageIds: [sent.message.id] });
  assert.ok(forwarded.ok, forwarded.error);
  assert.equal(forwarded.messages[0].sticker.id, entries[1].id);
  assert.equal((await fetch(file(entries[1]), { headers: headers(carol) })).status, 200);

  // The pack was edited in Telegram: one sticker disappeared and another was added.
  tg.setStickerPack([STATIC, EXTRA]);
  const updateStart = tg.messages.length;
  tg.add({ message: privateMessage(TELEGRAM, { sticker: STATIC }) });
  const updateOffer = await eventually(() => tg.messages.slice(updateStart).find(m =>
    m.reply_markup?.inline_keyboard?.[0]?.some(b => b.callback_data?.startsWith("axml:update:"))));
  const updateData = updateOffer.reply_markup.inline_keyboard[0][0].callback_data;
  callback(updateData, tg.messages.indexOf(updateOffer) + 1);
  await eventually(() => tg.messages.find(m => m.text === "Стикерпак «Тестовый набор» обновлён. Добавлено новых: 1, удалено: 1."));
  const refreshed = (await alice.req("stickerLibrary", { setId: sets[1].id })).items;
  assert.deepEqual(refreshed.map(item => item.format), ["png", "png"]);

  // A second refresh with no changes must report zero additions and removals.
  const secondUpdateStart = tg.messages.length;
  tg.add({ message: privateMessage(TELEGRAM, { sticker: STATIC }) });
  const secondOffer = await eventually(() => tg.messages.slice(secondUpdateStart).find(m =>
    m.reply_markup?.inline_keyboard?.[0]?.some(b => b.callback_data?.startsWith("axml:update:"))));
  callback(secondOffer.reply_markup.inline_keyboard[0][0].callback_data, tg.messages.indexOf(secondOffer) + 1);
  await eventually(() => tg.messages.find(m => m.text === "Новых стикеров не добавлено, удалённых: 0."));

  assert.equal((await alice.req("telegramStickerRevoke")).linked, false);
  assert.equal((await alice.req("stickerLibrary")).items.length, 2);
  tg.add({ message: privateMessage(TELEGRAM, { sticker: STATIC }) });
  await eventually(() => tg.messages.find(m => m.text.startsWith("Для импорта сначала привяжите аккаунт")));
});

test("просроченный токен, неверный формат и отзыв во время загрузки", async t => {
  const db = openDb(":memory:");
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-"));
  t.after(async () => { db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  const user = Number(db.prepare("INSERT INTO users (login,password,created_at) VALUES ('alice','test',0)").run().lastInsertRowid);
  const store = createStickerStore({ db, mediaDir, allowedOrigins: [] });
  const expired = store.beginLink(String(TELEGRAM));
  db.exec("UPDATE telegram_link_tokens SET expires_at=0");
  assert.throws(() => store.authorizeLink(user, expired), /устарела/);
  const token = store.authorizeLink(user, store.beginLink(String(TELEGRAM)));
  store.completeLink(String(TELEGRAM), token);
  assert.throws(() => store.completeLink(String(TELEGRAM), token), /устарела/);
  for (const bytes of [Buffer.from("invalid"), gzipSync(JSON.stringify({ ...ANIMATION, assets: [{ p: "https://invalid.example/a.png" }] }))]) {
    const offer = store.offer(String(TELEGRAM), ANIMATED);
    store.enqueue(String(TELEGRAM), offer.id, "one");
    const job = store.claim();
    await assert.rejects(store.importJob(job, { async download() { return bytes; } }), /формате/);
    store.fail(job);
  }
  const offer = store.offer(String(TELEGRAM), STATIC);
  store.enqueue(String(TELEGRAM), offer.id, "one");
  const running = store.claim();
  await assert.rejects(store.importJob(running, { async download() { store.revoke(user); return PNG; } }), /отозван/);
  assert.equal(db.prepare("SELECT status FROM sticker_import_jobs WHERE id=?").get(running.id).status, "cancelled");
  assert.deepEqual(store.listSets(user, 0).items, []);
  assert.deepEqual(await fs.readdir(path.join(mediaDir, "stickers")), []);
});


test("личная библиотека ограничена 30 наборами и удаляет самый старый", async t => {
  const db = openDb(":memory:");
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-limit-"));
  t.after(async () => { db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  const user = Number(db.prepare("INSERT INTO users (login,password,created_at) VALUES ('alice','test',0)").run().lastInsertRowid);
  const store = createStickerStore({ db, mediaDir, allowedOrigins: [] });
  const token = store.authorizeLink(user, store.beginLink(String(TELEGRAM)));
  store.completeLink(String(TELEGRAM), token);
  const telegram = {
    async getStickerSet(name) { return { name, title: name, sticker_type: "regular", stickers: [STATIC] }; },
    async download() { return PNG; }
  };
  for (let i = 1; i <= 31; i++) {
    const source = { ...STATIC, set_name: "Pack" + i };
    const offer = store.offer(String(TELEGRAM), source);
    assert.ok(offer?.id, "предложение импорта набора " + i);
    store.enqueue(String(TELEGRAM), offer.id, "set");
    const job = store.claim();
    await store.importJob(job, telegram);
    // Проверяем лимит библиотеки независимо от отдельного ограничения частоты импорта.
    db.prepare("UPDATE sticker_import_jobs SET updated_at=0 WHERE user_id=? AND status='succeeded'").run(user);
  }
  const sets = store.listSets(user, 0).items;
  assert.equal(sets.length, 30);
  assert.equal(sets[0].title, "Pack2");
  assert.equal(sets.at(-1).title, "Pack31");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_sticker_sets WHERE user_id=?").get(user).n, 30);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sticker_sets WHERE source_key='telegram:pack1'").get().n, 0);
});

async function importPack(store, telegramId, name) {
  const telegram = {
    async getStickerSet(setName) { return { name: setName, title: "Набор " + setName, sticker_type: "regular", stickers: [{ ...STATIC, file_unique_id: "u_" + setName, file_id: "static" }] }; },
    async download() { return PNG; }
  };
  const offer = store.offer(telegramId, { ...STATIC, set_name: name, file_unique_id: "u_" + name });
  store.enqueue(telegramId, offer.id, "set");
  await store.importJob(store.claim(), telegram);
}

test("порядок наборов меняется, набор удаляется только у владельца", async t => {
  const db = openDb(":memory:");
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-order-"));
  t.after(async () => { db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  const users = ["alice", "bob"].map(login => Number(db.prepare("INSERT INTO users (login,password,created_at) VALUES (?,'test',0)").run(login).lastInsertRowid));
  const store = createStickerStore({ db, mediaDir, allowedOrigins: [] });
  const ids = [String(TELEGRAM), String(TELEGRAM + 1)];
  users.forEach((user, i) => store.completeLink(ids[i], store.authorizeLink(user, store.beginLink(ids[i]))));
  for (const name of ["PackA", "PackB", "PackC"]) {
    await importPack(store, ids[0], name);
    db.prepare("UPDATE sticker_import_jobs SET updated_at=0 WHERE status='succeeded'").run();
  }
  await importPack(store, ids[1], "PackA");                        // PackA общий для двух пользователей
  const titles = user => store.listSets(user, 0).items.map(set => set.title);
  assert.deepEqual(titles(users[0]), ["Набор PackA", "Набор PackB", "Набор PackC"]);
  const before = store.manageSets(users[0]).items;
  assert.equal(before[0].count, 1);
  assert.equal(before[0].examples.length, 1);   // в наборе один стикер (примеров до 6)
  assert.deepEqual(store.moveSet(users[0], before[2].id, "up").items.map(set => set.title), ["Набор PackA", "Набор PackC", "Набор PackB"]);
  assert.deepEqual(titles(users[0]), ["Набор PackA", "Набор PackC", "Набор PackB"]);
  assert.deepEqual(store.moveSet(users[0], before[0].id, "up").items.map(set => set.title), ["Набор PackA", "Набор PackC", "Набор PackB"]);
  assert.deepEqual(titles(users[1]), ["Набор PackA"]);              // чужой порядок не затронут
  assert.throws(() => store.moveSet(users[0], before[0].id, "left"), /направление/);
  assert.throws(() => store.moveSet(users[1], before[1].id, "up"), /не найден/);
  // новый набор встаёт в конец
  await importPack(store, ids[0], "PackD");
  assert.equal(titles(users[0]).at(-1), "Набор PackD");
  // удаление у одного пользователя не трогает общий набор и его файлы
  const shared = before[0].id, stickerId = before[0].examples[0].id;
  assert.deepEqual(store.removeSet(users[0], shared).items.map(set => set.title), ["Набор PackC", "Набор PackB", "Набор PackD"]);
  assert.deepEqual(titles(users[1]), ["Набор PackA"]);
  assert.equal(store.canSend(users[0], stickerId), false);
  assert.equal(store.canSend(users[1], stickerId), true);
  assert.throws(() => store.removeSet(users[0], shared), /не найден/);
  // последний владелец: набор, стикеры и файл исчезают
  const key = db.prepare("SELECT storage_key FROM stickers WHERE id=?").get(stickerId).storage_key;
  store.removeSet(users[1], shared);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sticker_sets WHERE id=?").get(shared).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stickers WHERE id=?").get(stickerId).n, 0);
  // в тесте у всех наборов один и тот же PNG: файл остаётся, пока на него ссылается другой стикер
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM stickers WHERE storage_key=?").get(key).n > 0, true);
  assert.ok((await fs.stat(path.join(mediaDir, "stickers", key))).isFile());
});

test("действия управления стикерами проверяют данные", async t => {
  const db = openDb(":memory:"), tg = fakeTelegram();
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-manage-"));
  db.prepare("INSERT INTO users (login,password,created_at) VALUES (?,?,?)").run("alice", await hashPassword("password-alice"), Date.now());
  const app = createServer({ db, mediaDir, allowedOrigins: [ORIGIN],
    telegramOptions: { token: "123456789:fake_fake_fake_fake_fake_fake_fake", fetchImpl: tg.fetchImpl } });
  t.after(async () => { await app.close(); db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const alice = await client("ws://127.0.0.1:" + app.server.address().port + "/ws", "alice");
  assert.deepEqual((await alice.req("stickerSets")).items, []);
  assert.equal((await alice.req("stickerSetMove", { setId: "1", direction: "up" })).ok, false);
  assert.equal((await alice.req("stickerSetMove", { setId: 1, direction: "up" })).ok, false);
  assert.equal((await alice.req("stickerSetRemove", { setId: 0 })).ok, false);
  assert.equal((await alice.req("stickerSetRemove", { setId: 5 })).ok, false);
});

test("недавние стикеры: последние отправленные, без повторов, только из своих наборов", async t => {
  const db = openDb(":memory:");
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-recent-"));
  t.after(async () => { db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  const user = Number(db.prepare("INSERT INTO users (login,password,created_at) VALUES ('alice','test',0)").run().lastInsertRowid);
  const other = Number(db.prepare("INSERT INTO users (login,password,created_at) VALUES ('bob','test',0)").run().lastInsertRowid);
  const store = createStickerStore({ db, mediaDir, allowedOrigins: [] });
  const set = Number(db.prepare("INSERT INTO sticker_sets (source_key,title,sticker_type) VALUES ('s:t','Тест','regular')").run().lastInsertRowid);
  db.prepare("INSERT INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,1,1)").run(user, set);
  const chat = Number(db.prepare("INSERT INTO chats (type,name) VALUES ('group','g')").run().lastInsertRowid);
  const ids = [];
  for (let i = 0; i < 25; i++) {
    const sticker = Number(db.prepare("INSERT INTO stickers (telegram_file_id,storage_key,format,emoji,width,height) VALUES (?,?,?,?,?,?)")
      .run("f" + i, "k" + i, "webp", "😀", 512, 512).lastInsertRowid);
    db.prepare("INSERT INTO sticker_set_items (set_id,sticker_id) VALUES (?,?)").run(set, sticker);
    ids.push(sticker);
  }
  const send = (sender, sticker) => {
    const id = Number(db.prepare("INSERT INTO messages (chat_id,sender_id,text,created_at) VALUES (?,?,'',0)").run(chat, sender).lastInsertRowid);
    db.prepare("INSERT INTO message_stickers (message_id,sticker_id) VALUES (?,?)").run(id, sticker);
  };
  assert.deepEqual(store.recent(user).items, []);
  ids.forEach(id => send(user, id));
  send(other, ids[0]);                                  // чужие отправки не считаются
  send(user, ids[3]);                                   // повтор поднимает стикер наверх, без дубля
  const list = store.recent(user).items.map(item => item.id);
  assert.equal(list.length, 19);
  assert.equal(list[0], ids[3]);
  assert.equal(list[1], ids[24]);
  assert.equal(new Set(list).size, 19);
  assert.equal(store.recent(other).items.length, 0);
  db.prepare("DELETE FROM user_sticker_sets WHERE user_id=?").run(user);
  assert.deepEqual(store.recent(user).items, []);       // набор удалён — стикер недоступен для отправки
});

test("набор из чата: окно набора, добавление, просмотр файлов и кэш", async t => {
  const db = openDb(":memory:");
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-pack-"));
  for (const login of ["alice", "bob", "carol"])
    db.prepare("INSERT INTO users (login,password,created_at) VALUES (?,?,?)").run(login, await hashPassword("password-" + login), Date.now());
  const app = createServer({ db, mediaDir, allowedOrigins: [ORIGIN] });
  t.after(async () => { await app.close(); db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const address = "127.0.0.1:" + app.server.address().port;
  const [alice, bob, carol] = [await client("ws://" + address + "/ws", "alice"), await client("ws://" + address + "/ws", "bob"), await client("ws://" + address + "/ws", "carol")];
  const uid = login => Number(db.prepare("SELECT id FROM users WHERE login=?").get(login).id);
  // набор из трёх стикеров лежит у alice; в хранилище три разных файла
  await fs.mkdir(path.join(mediaDir, "stickers"), { recursive: true });
  const set = Number(db.prepare("INSERT INTO sticker_sets (source_key,title,sticker_type) VALUES ('telegram:cats','Коты','regular')").run().lastInsertRowid);
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const key = String(i).repeat(64) + ".png";
    await fs.writeFile(path.join(mediaDir, "stickers", key), PNG);
    const id = Number(db.prepare("INSERT INTO stickers (telegram_file_id,storage_key,format,emoji,width,height) VALUES (?,?,'png','😺',1,1)").run("c" + i, key).lastInsertRowid);
    db.prepare("INSERT INTO sticker_set_items (set_id,sticker_id) VALUES (?,?)").run(set, id);
    ids.push(id);
  }
  db.prepare("INSERT INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,1,1)").run(uid("alice"), set);
  const single = Number(db.prepare("INSERT INTO sticker_sets (source_key,title,sticker_type) VALUES ('single:" + uid("alice") + "','Отдельные стикеры','regular')").run().lastInsertRowid);
  await fs.writeFile(path.join(mediaDir, "stickers", "9".repeat(64) + ".png"), PNG);
  const lone = Number(db.prepare("INSERT INTO stickers (telegram_file_id,storage_key,format,emoji,width,height) VALUES ('lone',?,'png','😺',1,1)").run("9".repeat(64) + ".png").lastInsertRowid);
  db.prepare("INSERT INTO sticker_set_items (set_id,sticker_id) VALUES (?,?)").run(single, lone);
  db.prepare("INSERT INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,2,2)").run(uid("alice"), single);

  const chat = (await alice.req("openDm", { login: "bob" })).chat;
  const headers = user => ({ Authorization: "Bearer " + user.token, Origin: ORIGIN });
  const file = id => "http://" + address + "/media/sticker/" + id;
  assert.equal((await alice.req("stickerPack", { stickerId: ids[0] })).installed, true);
  assert.equal((await bob.req("stickerPack", { stickerId: ids[0] })).code, "sticker_not_found");   // bob ещё не видел стикер
  assert.equal((await fetch(file(ids[2]), { headers: headers(bob) })).status, 404);
  assert.equal((await alice.req("send", { chatId: chat.id, stickerId: ids[0] })).ok, true);
  assert.equal((await alice.req("send", { chatId: chat.id, stickerId: lone })).ok, true);

  const pack = await bob.req("stickerPack", { stickerId: ids[0] });
  assert.deepEqual(pack.set, { id: set, title: "Коты", count: 3 });
  assert.equal(pack.installed, false);
  assert.deepEqual(pack.items.map(item => item.id), ids);
  const loneInfo = await bob.req("stickerPack", { stickerId: lone });
  assert.equal(loneInfo.set, null);                                                              // отдельный стикер без набора
  assert.deepEqual(loneInfo.single, { id: lone, installed: false });
  assert.equal((await carol.req("stickerPack", { stickerId: ids[0] })).code, "sticker_not_found");
  assert.equal((await bob.req("stickerPack", { stickerId: "1" })).ok, false);
  // чужой набор можно смотреть целиком, пока в чате есть его стикер, но не чужую библиотеку
  const preview = await fetch(file(ids[2]), { headers: headers(bob) });
  assert.equal(preview.status, 200);
  assert.match(preview.headers.get("cache-control"), /private.*max-age=604800.*immutable/);
  assert.equal((await fetch(file(ids[2]), { headers: headers(carol) })).status, 404);
  assert.equal((await fetch(file(lone), { headers: headers(bob) })).status, 200);

  // добавление
  assert.equal((await carol.req("stickerSetAdd", { setId: set })).ok, false);                      // carol не видела набор
  assert.equal((await bob.req("stickerSetAdd", { setId: single })).ok, false);                      // «Отдельные стикеры» не добавляются
  assert.equal((await bob.req("stickerSetAdd", { setId: 0 })).ok, false);
  const added = await bob.req("stickerSetAdd", { setId: set });
  assert.deepEqual(added.items.map(item => item.title), ["Коты"]);
  assert.equal((await bob.req("stickerSetAdd", { setId: set })).items.length, 1);                   // повтор ничего не дублирует
  assert.equal((await bob.req("stickerPack", { stickerId: ids[0] })).installed, true);
  assert.equal((await bob.req("send", { chatId: chat.id, stickerId: ids[1] })).ok, true);
  // удаление у bob не трогает набор alice
  assert.equal((await bob.req("stickerSetRemove", { setId: set })).items.length, 0);
  assert.equal((await alice.req("stickerPack", { stickerId: ids[1] })).installed, true);
  assert.equal((await bob.req("stickerPack", { stickerId: ids[1] })).installed, false);
});

test("отдельные стикеры: добавление и удаление по одному", async t => {
  const db = openDb(":memory:");
  const mediaDir = await fs.mkdtemp(path.join(os.tmpdir(), "axml-stickers-single-"));
  for (const login of ["alice", "bob", "carol"])
    db.prepare("INSERT INTO users (login,password,created_at) VALUES (?,?,?)").run(login, await hashPassword("password-" + login), Date.now());
  const app = createServer({ db, mediaDir, allowedOrigins: [ORIGIN] });
  t.after(async () => { await app.close(); db.close(); await fs.rm(mediaDir, { recursive: true, force: true }); });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const url = "ws://127.0.0.1:" + app.server.address().port + "/ws";
  const [alice, bob, carol] = [await client(url, "alice"), await client(url, "bob"), await client(url, "carol")];
  const uid = login => Number(db.prepare("SELECT id FROM users WHERE login=?").get(login).id);
  await fs.mkdir(path.join(mediaDir, "stickers"), { recursive: true });
  const key = "7".repeat(64) + ".png";
  await fs.writeFile(path.join(mediaDir, "stickers", key), PNG);
  const sticker = Number(db.prepare("INSERT INTO stickers (telegram_file_id,storage_key,format,emoji,width,height) VALUES ('solo',?,'png','😺',1,1)").run(key).lastInsertRowid);
  const mine = Number(db.prepare("INSERT INTO sticker_sets (source_key,title,sticker_type) VALUES (?,'Отдельные стикеры','regular')").run("single:" + uid("alice")).lastInsertRowid);
  db.prepare("INSERT INTO sticker_set_items (set_id,sticker_id) VALUES (?,?)").run(mine, sticker);
  db.prepare("INSERT INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,1,1)").run(uid("alice"), mine);
  const chat = (await alice.req("openDm", { login: "bob" })).chat;
  assert.deepEqual((await alice.req("stickerPack", { stickerId: sticker })).single, { id: sticker, installed: true });
  assert.equal((await alice.req("send", { chatId: chat.id, stickerId: sticker })).ok, true);

  assert.equal((await bob.req("stickerSingleAdd", { stickerId: sticker })).items.length, 1);      // bob видит стикер в чате
  assert.equal((await carol.req("stickerSingleAdd", { stickerId: sticker })).code, "sticker_not_found");
  assert.equal((await bob.req("stickerSingleAdd", { stickerId: "1" })).ok, false);
  assert.deepEqual((await bob.req("stickerPack", { stickerId: sticker })).single, { id: sticker, installed: true });
  const sets = (await bob.req("stickerSets")).items;
  assert.deepEqual(sets.map(set => [set.title, set.count]), [["Отдельные стикеры", 1]]);
  assert.equal((await bob.req("stickerSingleAdd", { stickerId: sticker })).items.length, 1);      // повтор ничего не дублирует
  assert.equal((await bob.req("send", { chatId: chat.id, stickerId: sticker })).ok, true);         // теперь доступен для отправки

  assert.equal((await bob.req("stickerSingleRemove", { stickerId: sticker })).items.length, 0);
  assert.equal((await bob.req("stickerSingleRemove", { stickerId: sticker })).code, "sticker_not_found");
  assert.deepEqual((await bob.req("stickerPack", { stickerId: sticker })).single, { id: sticker, installed: false });
  assert.deepEqual((await alice.req("stickerPack", { stickerId: sticker })).single, { id: sticker, installed: true });  // у alice остался
  // последний владелец убирает стикер, но он ещё есть в сообщениях: файл остаётся
  assert.equal((await alice.req("stickerSingleRemove", { stickerId: sticker })).items.length, 0);
  assert.ok((await fs.stat(path.join(mediaDir, "stickers", key))).isFile());
});
