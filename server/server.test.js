const test = require("node:test");
const assert = require("node:assert");
const WebSocket = require("ws");
const { openDb, hashPassword } = require("./db");
const { createServer } = require("./server");

const ORIGIN = "https://xm.example";

async function setup(t) {
  const db = openDb(":memory:");
  for (const login of ["alice", "bob", "carol"]) {
    db.prepare("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)").run(login, await hashPassword("password-" + login), Date.now());
  }
  const app = createServer({ db, allowedOrigins: [ORIGIN, "https://xml.mazafakers.ru"] });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const url = "ws://127.0.0.1:" + app.server.address().port + "/ws";
  t.after(() => app.close());
  return { db, url };
}

function client(url, origin = ORIGIN, headers = {}) {
  return new Promise((ok, fail) => {
    const ws = new WebSocket(url, { origin, headers });
    const wait = new Map(), events = [];
    let rid = 0;
    ws.on("message", raw => {
      const data = JSON.parse(raw);
      if (data.type === "reply") wait.get(data.rid)(data); else events.push(data);
    });
    ws.on("error", fail);
    ws.on("open", () => ok({
      events,
      req: (type, data = {}) => new Promise(done => { wait.set(++rid, done); ws.send(JSON.stringify({ ...data, type, rid })); })
    }));
  });
}

async function signIn(url, login, password = "password-" + login) {
  const c = await client(url);
  const reply = await c.req("login", { login, password });
  assert.ok(reply.ok, reply.error);
  c.token = reply.token;
  return c;
}
const pause = () => new Promise(done => setTimeout(done, 100));

test("чужой Origin и localhost через туннель отклоняются", async t => {
  const { url } = await setup(t);
  await assert.rejects(client(url, "https://evil.example"), /403/);
  await assert.rejects(client(url, "http://localhost:3000", { "cf-connecting-ip": "1.2.3.4" }), /403/);
});

test("без входа ничего нельзя, регистрации нет", async t => {
  const { url } = await setup(t);
  const c = await client(url);
  for (const type of ["users", "send", "register", "constructor"]) assert.strictEqual((await c.req(type)).code, "auth");
});

test("регистрация через AVORERXML создаёт аккаунт и авторизует его", async t => {
  const { url, db } = await setup(t);
  const c = await client(url, "https://xml.mazafakers.ru");

  const registered = await c.req("register", {
    login: "newuser",
    password: "newuser-password"
  });

  assert.ok(registered.ok, registered.error);
  assert.ok(registered.token);
  assert.strictEqual(registered.login, "newuser");
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM users WHERE login = ?").get("newuser").n, 1);

  const resumed = await c.req("resume", { token: registered.token });
  assert.ok(resumed.ok, resumed.error);
  assert.strictEqual(resumed.login, "newuser");

  const duplicate = await c.req("register", {
    login: "newuser",
    password: "another-password"
  });
  assert.ok(!duplicate.ok, "Повторная регистрация занятого логина должна отклоняться.");

  const oldSite = await client(url, ORIGIN);
  const forbidden = await oldSite.req("register", {
    login: "oldsiteuser",
    password: "oldsite-password"
  });
  assert.strictEqual(forbidden.code, "auth");
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM users WHERE login = ?").get("oldsiteuser").n, 0);
});

test("подбор пароля ограничен даже параллельными соединениями", async t => {
  const { url } = await setup(t);
  const clients = await Promise.all(Array.from({ length: 12 }, () => client(url)));
  const replies = await Promise.all(clients.map(c => c.req("login", { login: "alice", password: "wrong-password" })));
  assert.strictEqual(replies.filter(r => r.error === "Неверный логин или пароль.").length, 5);
});

test("диалог, реальное время, история, чужие чаты закрыты", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice"), b = await signIn(url, "bob"), c = await signIn(url, "carol");
  const dm = await a.req("openDm", { login: "BOB" });
  const sent = await a.req("send", { chatId: dm.chat.id, text: "<b>привет</b>" });
  assert.ok(sent.message.time);
  await pause();
  const got = b.events.find(e => e.type === "message");
  assert.strictEqual(got.message.text, "<b>привет</b>");
  assert.strictEqual(got.chat.name, "alice");
  assert.strictEqual(c.events.length, 0);
  assert.strictEqual((await b.req("openDm", { login: "alice" })).messages.length, 1);
  for (const type of ["open", "history", "send"]) assert.strictEqual((await c.req(type, { chatId: dm.chat.id, text: "x" })).code, "no_chat");
});

test("список личных диалогов содержит только доступные пользователю чаты", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice"), b = await signIn(url, "bob"), c = await signIn(url, "carol");

  assert.deepStrictEqual((await a.req("dialogs")).dialogs, []);
  assert.deepStrictEqual((await b.req("dialogs")).dialogs, []);

  const dm = await a.req("openDm", { login: "bob" });
  const aDialogs = (await a.req("dialogs")).dialogs;
  const bDialogs = (await b.req("dialogs")).dialogs;
  const cDialogs = (await c.req("dialogs")).dialogs;

  assert.deepStrictEqual(aDialogs.map(d => d.name), ["bob"]);
  assert.deepStrictEqual(bDialogs.map(d => d.name), ["alice"]);
  assert.deepStrictEqual(cDialogs, []);
  assert.strictEqual(aDialogs[0].id, dm.chat.id);
});

test("непрочитанные сообщения считаются отдельно и сбрасываются при открытии", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");

  const dm = await a.req("openDm", { login: "bob" });
  await a.req("send", { chatId: dm.chat.id, text: "личное сообщение" });
  await pause();

  let bDialogs = (await b.req("dialogs")).dialogs;
  assert.strictEqual(bDialogs[0].unread, 1);
  assert.strictEqual((await a.req("dialogs")).dialogs[0].unread, 0);

  const openedDm = await b.req("openDm", { login: "alice" });
  assert.strictEqual(openedDm.messages.length, 1);
  assert.strictEqual((await b.req("dialogs")).dialogs[0].unread, 0);

  const group = await a.req("createGroup", { name: "Тест непрочитанных" });
  await a.req("invite", { chatId: group.chat.id, login: "bob" });
  await a.req("send", { chatId: group.chat.id, text: "сообщение в группе" });
  await pause();

  let bGroups = (await b.req("groups")).groups;
  assert.strictEqual(bGroups[0].unread, 1);

  await b.req("openGroup", { name: group.chat.name });
  bGroups = (await b.req("groups")).groups;
  assert.strictEqual(bGroups[0].unread, 0);
});

test("удаление личного диалога удаляет переписку у обоих", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");

  const dm = await a.req("openDm", { login: "bob" });
  await a.req("send", { chatId: dm.chat.id, text: "сообщение для удаления" });
  await pause();

  const deleted = await a.req("deleteDm", { chatId: dm.chat.id });
  assert.ok(deleted.ok, deleted.error);
  assert.strictEqual(deleted.deleted, true);
  await pause();
  assert.ok(b.events.some(e => e.type === "chat_deleted" && e.chatId === dm.chat.id));

  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM chats WHERE id = ?").get(dm.chat.id).n, 0);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?").get(dm.chat.id).n, 0);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM members WHERE chat_id = ?").get(dm.chat.id).n, 0);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM chat_reads WHERE chat_id = ?").get(dm.chat.id).n, 0);

  assert.deepStrictEqual((await a.req("dialogs")).dialogs, []);
  assert.deepStrictEqual((await b.req("dialogs")).dialogs, []);

  const recreated = await b.req("openDm", { login: "alice" });
  assert.notStrictEqual(recreated.chat.id, dm.chat.id);
  assert.deepStrictEqual(recreated.messages, []);

  const group = await a.req("createGroup", { name: "Не удалять" });
  const denied = await a.req("deleteDm", { chatId: group.chat.id });
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM chats WHERE id = ?").get(group.chat.id).n, 1);
});

test("история листается страницами по 50", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const { chat } = await a.req("openDm", { login: "bob" });
  for (let i = 1; i <= 120; i++) db.prepare("INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, 1, ?, ?)").run(chat.id, "m" + i, i);
  let page = await a.req("open", { chatId: chat.id });
  let total = page.messages.length;
  while (page.more) { page = await a.req("history", { chatId: chat.id, before: page.messages[0].id }); total += page.messages.length; }
  assert.strictEqual(total, 120);
});

test("группы: создание, приглашение, участники, выход", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice"), b = await signIn(url, "bob"), c = await signIn(url, "carol");
  const { chat } = await a.req("createGroup", { name: "  Команда   РАСХОД " });
  assert.strictEqual(chat.name, "Команда РАСХОД");
  assert.ok(!(await b.req("createGroup", { name: "команда расход" })).ok);
  assert.ok(!(await c.req("invite", { chatId: chat.id, login: "carol" })).ok);
  assert.ok((await a.req("invite", { chatId: chat.id, login: "bob" })).ok);
  assert.ok((await b.req("openGroup", { name: "КОМАНДА расход" })).ok);
  assert.deepStrictEqual((await b.req("members", { chatId: chat.id })).members.map(m => m.login), ["alice", "bob"]);
  await b.req("send", { chatId: chat.id, text: "всем привет" });
  await pause();
  assert.ok(a.events.some(e => e.type === "message" && e.message.from === "bob"));
  await b.req("leave", { chatId: chat.id });
  assert.strictEqual((await b.req("send", { chatId: chat.id, text: "ещё" })).code, "no_chat");
  assert.ok((await a.req("leave", { chatId: chat.id })).deleted);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
});

test("смена логина и пароля, выход отзывает сеанс", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice"), other = await signIn(url, "alice");
  assert.ok(!(await a.req("rename", { login: "bob", password: "password-alice" })).ok);
  assert.ok(!(await a.req("rename", { login: "alisa", password: "nope" })).ok);
  assert.ok((await a.req("rename", { login: "alisa", password: "password-alice" })).ok);
  assert.ok((await a.req("passwd", { password: "password-alice", next: "brand-new-pass" })).ok);
  assert.strictEqual((await other.req("whoami")).code, "auth");
  const again = await client(url);
  assert.ok((await again.req("resume", { token: a.token })).ok);
  await again.req("logout");
  assert.strictEqual((await a.req("whoami")).code, "auth");
  await signIn(url, "alisa", "brand-new-pass");
});

test("ссылки-приглашения: создание, просмотр, вступление и уведомления", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");

  const { chat } = await a.req("createGroup", { name: "Invite Test" });

  const created = await a.req("createInvite", { chatId: chat.id });
  assert.ok(created.ok, created.error);
  assert.match(created.url, /^https:\/\/xml\.mazafakers\.ru\/\?invite=[A-Za-z0-9_-]{43}$/);

  const token = new URL(created.url).searchParams.get("invite");

  const listed = await a.req("listInvites", { chatId: chat.id });
  assert.ok(listed.ok, listed.error);
  assert.strictEqual(listed.invites.length, 1);
  assert.strictEqual(listed.invites[0].usesCount, 0);
  assert.ok(!JSON.stringify(listed.invites).includes(token));

  const preview = await b.req("checkInvite", { token });
  assert.ok(preview.ok, preview.error);
  assert.strictEqual(preview.chat.id, chat.id);
  assert.strictEqual(preview.chat.name, "Invite Test");
  assert.strictEqual(preview.alreadyMember, false);
  assert.strictEqual(preview.remainingUses, null);

  const joined = await b.req("joinByInvite", { token });
  assert.ok(joined.ok, joined.error);
  assert.strictEqual(joined.joined, true);
  assert.strictEqual(joined.chat.id, chat.id);

  assert.strictEqual((await b.req("joinByInvite", { token })).code, "already_member");

  await pause();
  assert.ok(a.events.some(e => e.type === "group_event" && e.text.includes("bob")));
  assert.ok((await b.req("members", { chatId: chat.id })).members.some(m => m.login === "bob"));

  const ownPreview = await b.req("checkInvite", { token });
  assert.ok(ownPreview.ok, ownPreview.error);
  assert.strictEqual(ownPreview.alreadyMember, true);

  assert.ok(!(await c.req("createInvite", { chatId: chat.id })).ok);
  assert.ok(!(await c.req("listInvites", { chatId: chat.id })).ok);
  assert.ok(!(await c.req("revokeInvite", { chatId: chat.id, inviteId: listed.invites[0].id })).ok);

  assert.strictEqual(db.prepare("SELECT uses_count AS n FROM group_invites").get().n, 1);
});

test("ссылки-приглашения: лимит, отзыв, срок действия и ошибки", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");

  const { chat } = await a.req("createGroup", { name: "Invite Limits" });

  assert.ok(!(await a.req("createInvite", { chatId: chat.id, expiresInHours: 0 })).ok);
  assert.ok(!(await a.req("createInvite", { chatId: chat.id, maxUses: 1001 })).ok);

  const limited = await a.req("createInvite", { chatId: chat.id, maxUses: 1 });
  assert.ok(limited.ok, limited.error);
  const limitedToken = new URL(limited.url).searchParams.get("invite");

  const preview = await b.req("checkInvite", { token: limitedToken });
  assert.ok(preview.ok, preview.error);
  assert.strictEqual(preview.remainingUses, 1);

  assert.ok((await b.req("joinByInvite", { token: limitedToken })).ok);
  assert.strictEqual((await c.req("checkInvite", { token: limitedToken })).code, "invite_exhausted");
  assert.strictEqual((await c.req("joinByInvite", { token: limitedToken })).code, "invite_exhausted");

  const revocable = await a.req("createInvite", { chatId: chat.id });
  assert.ok(revocable.ok, revocable.error);
  const revocableToken = new URL(revocable.url).searchParams.get("invite");
  const revocableId = db.prepare("SELECT id FROM group_invites WHERE chat_id = ? AND max_uses IS NULL ORDER BY id DESC LIMIT 1").get(chat.id).id;

  assert.ok((await a.req("revokeInvite", { chatId: chat.id, inviteId: revocableId })).ok);
  assert.strictEqual((await c.req("checkInvite", { token: revocableToken })).code, "invite_revoked");

  const expiring = await a.req("createInvite", { chatId: chat.id, expiresInHours: 1 });
  assert.ok(expiring.ok, expiring.error);
  const expiringToken = new URL(expiring.url).searchParams.get("invite");
  const expiringId = db.prepare("SELECT id FROM group_invites WHERE chat_id = ? ORDER BY id DESC LIMIT 1").get(chat.id).id;

  db.prepare("UPDATE group_invites SET expires_at = ? WHERE id = ?").run(Date.now() - 1000, expiringId);
  assert.strictEqual((await c.req("checkInvite", { token: expiringToken })).code, "invite_expired");

  assert.strictEqual((await c.req("checkInvite", { token: "invalid" })).code, "invite_invalid");
  assert.strictEqual((await c.req("joinByInvite", { token: "invalid" })).code, "invite_invalid");

  const list = await a.req("listInvites", { chatId: chat.id });
  assert.ok(list.ok, list.error);
  assert.ok(list.invites.some(i => i.revoked));
  assert.ok(list.invites.some(i => i.expired));
  assert.ok(list.invites.some(i => i.exhausted));
});
