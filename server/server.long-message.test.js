const test = require("node:test");
const assert = require("node:assert/strict");
const WebSocket = require("ws");
const { openDb, hashPassword } = require("./db");
const { createServer } = require("./server");

const ORIGIN = "https://xm.example";

async function setup(t) {
  const db = openDb(":memory:");
  for (const login of ["alice", "bob"]) {
    db.prepare("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)")
      .run(login, await hashPassword("password-" + login), Date.now());
  }

  const app = createServer({
    db,
    allowedOrigins: [ORIGIN],
    emailCodeSecret: "long-message-test-secret"
  });
  await new Promise(resolve => app.server.listen(0, "127.0.0.1", resolve));
  const url = "ws://127.0.0.1:" + app.server.address().port + "/ws";
  t.after(() => app.close());
  return { db, url };
}

function connect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { origin: ORIGIN });
    const waiting = new Map();
    const events = [];
    let rid = 0;

    ws.on("message", raw => {
      const data = JSON.parse(raw);
      if (data.type === "reply") {
        const done = waiting.get(data.rid);
        if (done) {
          waiting.delete(data.rid);
          done(data);
        }
      } else {
        events.push(data);
      }
    });
    ws.on("error", reject);
    const closed = new Promise(done => ws.once("close", done));
    ws.on("open", () => resolve({
      events,
      closed,
      req(type, data = {}) {
        const id = ++rid;
        return new Promise(done => {
          waiting.set(id, done);
          ws.send(JSON.stringify({ ...data, type, rid: id }));
        });
      },
      close() {
        return new Promise(done => {
          if (ws.readyState === WebSocket.CLOSED) return done();
          ws.once("close", done);
          ws.close();
        });
      }
    }));
  });
}

async function signIn(url, login) {
  const client = await connect(url);
  const result = await client.req("login", {
    login,
    password: "password-" + login
  });
  assert.ok(result.ok, result.error);
  return client;
}

async function waitFor(predicate, timeout = 3000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeout) throw new Error("Истекло время ожидания WebSocket-событий.");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

test("длинный текст делится на сообщения и целиком доставляется обоим участникам", async t => {
  const { db, url } = await setup(t);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const opened = await alice.req("openDm", { login: "bob" });
  const chatId = opened.chat.id;

  // Более 16 КБ в UTF-8: проверяем увеличенный лимит WebSocket и Unicode.
  const original = ("Привет, мир! 😀 Это длинное сообщение.\n").repeat(500).trim();
  assert.ok(Buffer.byteLength(JSON.stringify({ type: "send", chatId, text: original })) > 16 * 1024);

  const sent = await alice.req("send", { chatId, text: original });
  assert.ok(sent.ok, sent.error);
  assert.ok(sent.messages.length > 1);
  assert.strictEqual(sent.message.id, sent.messages[0].id);
  assert.strictEqual(sent.messages.map(message => message.text).join(""), original);

  for (const message of sent.messages) {
    assert.ok(Array.from(message.text).length <= 2000);
  }
  for (let i = 1; i < sent.messages.length; i++) {
    assert.ok(sent.messages[i].id > sent.messages[i - 1].id);
  }

  await waitFor(() =>
    bob.events.filter(event => event.type === "message" && event.message.chatId === chatId).length === sent.messages.length
  );
  await waitFor(() =>
    alice.events.filter(event => event.type === "message" && event.message.chatId === chatId).length === sent.messages.length - 1
  );

  const received = bob.events
    .filter(event => event.type === "message" && event.message.chatId === chatId)
    .map(event => event.message);
  assert.deepStrictEqual(received.map(message => message.id), sent.messages.map(message => message.id));
  assert.strictEqual(received.map(message => message.text).join(""), original);

  const senderExtra = alice.events
    .filter(event => event.type === "message" && event.message.chatId === chatId)
    .map(event => event.message);
  assert.deepStrictEqual(senderExtra.map(message => message.id), sent.messages.slice(1).map(message => message.id));

  const bobDialogs = await bob.req("dialogs");
  const bobDialog = bobDialogs.dialogs.find(dialog => dialog.id === chatId);
  assert.strictEqual(bobDialog.unread, sent.messages.length);

  const saved = db.prepare("SELECT text FROM messages WHERE chat_id = ? ORDER BY id").all(chatId);
  assert.strictEqual(saved.map(row => row.text).join(""), original);

  await alice.close();
  await bob.close();
});

test("длинное сообщение с emoji не разрывает суррогатные пары и не теряет символы", async t => {
  const { url } = await setup(t);
  const alice = await signIn(url, "alice");
  const opened = await alice.req("open", {
    chatId: (await alice.req("dialogs")).dialogs.find(dialog => dialog.type === "favorites").id
  });
  const original = "😀".repeat(2501) + " конец";
  const sent = await alice.req("send", { chatId: opened.chat.id, text: original });
  assert.ok(sent.ok, sent.error);
  assert.strictEqual(sent.messages.map(message => message.text).join(""), original);
  assert.ok(sent.messages.every(message => !message.text.includes("\uFFFD")));
  assert.ok(sent.messages.every(message => Array.from(message.text).length <= 2000));
  await alice.close();
});

test("слишком большой текст отклоняется целиком без частичного сохранения", async t => {
  const { db, url } = await setup(t);
  const alice = await signIn(url, "alice");
  const favorites = (await alice.req("dialogs")).dialogs.find(dialog => dialog.type === "favorites");
  const result = await alice.req("send", {
    chatId: favorites.id,
    text: "x".repeat(100001)
  });
  assert.strictEqual(result.ok, false);
  assert.match(result.error, /100000/);
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ?").get(favorites.id).n,
    0
  );
  await alice.close();
});

test("длинный текст делится по пробелам и переносам, а не посреди слова", async t => {
  const { url } = await setup(t);
  const alice = await signIn(url, "alice");
  const favorites = (await alice.req("dialogs")).dialogs.find(dialog => dialog.type === "favorites");
  for (const gap of [" ", "\n"]) {
    const sent = await alice.req("send", { chatId: favorites.id, text: ("слово" + gap).repeat(700) + "конец" });
    assert.ok(sent.ok, sent.error);
    assert.ok(sent.messages.length > 1);
    for (const message of sent.messages.slice(0, -1)) assert.ok(message.text.endsWith("слово" + gap));
  }
  await alice.close();
});

test("лимит отправки считает части длинных сообщений", async t => {
  const { url } = await setup(t);
  const alice = await signIn(url, "alice");
  const favorites = (await alice.req("dialogs")).dialogs.find(dialog => dialog.type === "favorites");
  const send = text => alice.req("send", { chatId: favorites.id, text });
  const longest = await send("x".repeat(100000)); // один максимальный текст проходит
  assert.ok(longest.ok, longest.error);
  assert.strictEqual((await send("x".repeat(100000))).ok, false);
  assert.ok((await send("короткое")).ok);
  await alice.close();
});

test("до входа большие пакеты отклоняются", async t => {
  const { url } = await setup(t);
  const client = await connect(url);
  client.req("login", { login: "alice", password: "x".repeat(20000) });
  await client.closed;
});
