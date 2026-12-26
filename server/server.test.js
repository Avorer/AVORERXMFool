const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const WebSocket = require("ws");
const { openDb, ensureSystemChats, hashPassword } = require("./db");
const { createServer } = require("./server");
const webPush = require("web-push");
const testVapidKeys = webPush.generateVAPIDKeys();
const testPushKeys = {
  p256dh: Buffer.alloc(65, 1).toString("base64url"),
  auth: Buffer.alloc(16, 2).toString("base64url")
};

const ORIGIN = "https://xm.example";

async function setup(t, sendEmailOverride = null, pushOptions = {}) {
  const db = openDb(":memory:");
  for (const login of ["alice", "bob", "carol"]) {
    db.prepare("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)").run(login, await hashPassword("password-" + login), Date.now());
  }
  const sentEmails = [];
  const app = createServer({
    db,
    allowedOrigins: [ORIGIN, "https://xm.avorerxml.ru"],
    emailCodeSecret: "test-only-email-code-secret",
    sendEmail: sendEmailOverride || (async message => { sentEmails.push(message); }),
    pushOptions
  });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const url = "ws://127.0.0.1:" + app.server.address().port + "/ws";
  t.after(() => app.close());
  return { db, url, sentEmails };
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
      req: (type, data = {}) => new Promise(done => { wait.set(++rid, done); ws.send(JSON.stringify({ ...data, type, rid })); }),
      close: () => new Promise(done => {
        if (ws.readyState === WebSocket.CLOSED) return done();
        ws.once("close", done);
        ws.close();
      })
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

test("регистрация требует подтверждения email и затем авторизует пользователя", async t => {
  const { url, db, sentEmails } = await setup(t);
  const c = await client(url, "https://xm.avorerxml.ru");

  const started = await c.req("registerStart", {
    login: "newuser",
    password: "newuser-password",
    email: "NewUser@Example.com"
  });

  assert.ok(started.ok, started.error);
  assert.ok(started.challengeId);
  assert.strictEqual(started.expiresIn, 600);
  assert.strictEqual(started.resendAfter, 60);
  assert.strictEqual(sentEmails.length, 1);
  assert.strictEqual(sentEmails[0].to, "newuser@example.com");
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM users WHERE login = ?").get("newuser").n,
    0,
    "До подтверждения email аккаунт не должен создаваться."
  );

  const codeMatch = sentEmails[0].text.match(/\b(\d{6})\b/);
  assert.ok(codeMatch, "В тестовом письме должен быть шестизначный код.");

  const registered = await c.req("registerVerify", {
    challengeId: started.challengeId,
    code: codeMatch[1]
  });

  assert.ok(registered.ok, registered.error);
  assert.ok(registered.token);
  assert.strictEqual(registered.login, "newuser");
  assert.strictEqual(
    db.prepare(`SELECT COUNT(*) AS n FROM members m
      JOIN system_chats sc ON sc.chat_id = m.chat_id
      WHERE m.user_id = (SELECT id FROM users WHERE login = ?) AND sc.kind = 'favorites'`)
      .get("newuser").n,
    1,
    "Новый аккаунт должен получить собственные Избранные."
  );

  const created = db.prepare(
    "SELECT email, email_verified_at FROM users WHERE login = ?"
  ).get("newuser");
  assert.strictEqual(created.email, "newuser@example.com");
  assert.ok(created.email_verified_at);

  const resumed = await c.req("resume", { token: registered.token });
  assert.ok(resumed.ok, resumed.error);
  assert.strictEqual(resumed.login, "newuser");

  const duplicate = await c.req("registerStart", {
    login: "newuser",
    password: "another-password",
    email: "another@example.com"
  });
  assert.ok(!duplicate.ok, "Повторная регистрация занятого логина должна отклоняться.");
  assert.strictEqual(duplicate.code, "login_taken");

  const oldSite = await client(url, ORIGIN);
  const forbidden = await oldSite.req("registerStart", {
    login: "oldsiteuser",
    password: "oldsite-password",
    email: "oldsite@example.com"
  });
  assert.strictEqual(forbidden.code, "auth");
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM users WHERE login = ?").get("oldsiteuser").n,
    0
  );
});


test("после пяти неверных кодов заявка блокируется", async t => {
  const { url, sentEmails, db } = await setup(t);
  const c = await client(url, "https://xm.avorerxml.ru");

  const started = await c.req("registerStart", {
    login: "lockeduser",
    password: "lockeduser-password",
    email: "locked@example.com"
  });
  assert.ok(started.ok, started.error);

  const realCode = sentEmails[0].text.match(/\b(\d{6})\b/)[1];

  for (let i = 0; i < 5; i++) {
    const wrong = await c.req("registerVerify", {
      challengeId: started.challengeId,
      code: String((Number(realCode) + i + 1) % 1000000).padStart(6, "0")
    });
    assert.strictEqual(wrong.code, "invalid_code");
  }

  const correctAfterLimit = await c.req("registerVerify", {
    challengeId: started.challengeId,
    code: realCode
  });
  assert.strictEqual(correctAfterLimit.code, "invalid_code");
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM users WHERE login = ?").get("lockeduser").n,
    0
  );
});

test("ошибка отправки письма удаляет заявку и не раскрывает данные провайдера", async t => {
  const db = openDb(":memory:");
  for (const login of ["alice", "bob", "carol"]) {
    db.prepare("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)")
      .run(login, await hashPassword("password-" + login), Date.now());
  }

  const app = createServer({
    db,
    allowedOrigins: [ORIGIN, "https://xm.avorerxml.ru"],
    emailCodeSecret: "test-only-email-code-secret",
    sendEmail: async () => {
      throw new Error("RESEND_SECRET_INTERNAL_ERROR");
    }
  });

  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  const url = "ws://127.0.0.1:" + app.server.address().port + "/ws";
  t.after(() => app.close());

  const c = await client(url, "https://xm.avorerxml.ru");
  const result = await c.req("registerStart", {
    login: "mailfail",
    password: "mailfail-password",
    email: "mailfail@example.com"
  });

  assert.strictEqual(result.code, "email_send_failed");
  assert.ok(!JSON.stringify(result).includes("RESEND_SECRET_INTERNAL_ERROR"));
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM email_challenges WHERE email = ?")
      .get("mailfail@example.com").n,
    0
  );
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM users WHERE login = ?").get("mailfail").n,
    0
  );

  await c.close();
});

test("повторная отправка кода соблюдает cooldown и отменяет старый код", async t => {
  const { url, db, sentEmails } = await setup(t);
  const c = await client(url, "https://xm.avorerxml.ru");

  const started = await c.req("registerStart", {
    login: "resenduser",
    password: "resend-password",
    email: "resend@example.com"
  });
  assert.ok(started.ok, started.error);

  const tooSoon = await c.req("emailCodeResend", {
    challengeId: started.challengeId
  });
  assert.ok(!tooSoon.ok);
  assert.strictEqual(tooSoon.code, "cooldown");
  assert.strictEqual(sentEmails.length, 1);

  db.prepare("UPDATE email_challenges SET resend_after = 0 WHERE id = ?")
    .run(started.challengeId);

  const resent = await c.req("emailCodeResend", {
    challengeId: started.challengeId
  });
  assert.ok(resent.ok, resent.error);
  assert.ok(resent.challengeId);
  assert.notStrictEqual(resent.challengeId, started.challengeId);
  assert.strictEqual(sentEmails.length, 2);

  const oldCode = sentEmails[0].text.match(/\b(\d{6})\b/)[1];
  const newCode = sentEmails[1].text.match(/\b(\d{6})\b/)[1];

  const oldAttempt = await c.req("registerVerify", {
    challengeId: started.challengeId,
    code: oldCode
  });
  assert.ok(!oldAttempt.ok, "Старый код после повторной отправки должен быть недействителен.");

  const verified = await c.req("registerVerify", {
    challengeId: resent.challengeId,
    code: newCode
  });
  assert.ok(verified.ok, verified.error);
  assert.strictEqual(verified.login, "resenduser");
});

test("восстановление пароля не ждёт завершения отправки письма", async t => {
  let releaseSend;
  let markSendStarted;
  const sendStarted = new Promise(resolve => { markSendStarted = resolve; });
  const sendBlocked = new Promise(resolve => { releaseSend = resolve; });
  const { url, db } = await setup(t, async () => {
    markSendStarted();
    await sendBlocked;
  });

  db.prepare(
    "UPDATE users SET email = ?, email_verified_at = ? WHERE login = ?"
  ).run("alice@example.com", Date.now(), "alice");

  const c = await client(url, "https://xm.avorerxml.ru");
  const request = c.req("forgotPasswordStart", { email: "alice@example.com" });
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("Сервер дождался отправки письма вместо немедленного ответа.")), 1500);
  });
  const started = await Promise.race([request, timeout]);

  assert.ok(started.ok, started.error);
  assert.ok(started.challengeId);
  await sendStarted;
  releaseSend();
  await c.close();
});

test("восстановление пароля меняет пароль и отзывает все сессии", async t => {
  const { url, db, sentEmails } = await setup(t);

  db.prepare(
    "UPDATE users SET email = ?, email_verified_at = ? WHERE login = ?"
  ).run("alice@example.com", Date.now(), "alice");

  const deviceOne = await signIn(url, "alice");
  const deviceTwo = await signIn(url, "alice");
  const resetClient = await client(url, "https://xm.avorerxml.ru");

  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = (SELECT id FROM users WHERE login = 'alice')").get().n,
    2
  );

  const started = await resetClient.req("forgotPasswordStart", {
    email: "ALICE@example.com"
  });

  assert.ok(started.ok, started.error);
  assert.ok(started.challengeId);
  assert.strictEqual(sentEmails.length, 1);
  assert.strictEqual(sentEmails[0].to, "alice@example.com");

  const code = sentEmails[0].text.match(/\b(\d{6})\b/)[1];

  const wrongCode = await resetClient.req("forgotPasswordReset", {
    challengeId: started.challengeId,
    code: code === "000000" ? "000001" : "000000",
    newPassword: "alice-new-password"
  });
  assert.ok(!wrongCode.ok);
  assert.strictEqual(wrongCode.code, "invalid_code");

  const reset = await resetClient.req("forgotPasswordReset", {
    challengeId: started.challengeId,
    code,
    newPassword: "alice-new-password"
  });

  assert.ok(reset.ok, reset.error);
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = (SELECT id FROM users WHERE login = 'alice')").get().n,
    0
  );

  await pause();
  assert.ok(deviceOne.events.some(event => event.type === "kicked"));
  assert.ok(deviceTwo.events.some(event => event.type === "kicked"));

  const oldLogin = await (await client(url)).req("login", {
    login: "alice",
    password: "password-alice"
  });
  assert.ok(!oldLogin.ok);

  const newLogin = await (await client(url)).req("login", {
    login: "alice",
    password: "alice-new-password"
  });
  assert.ok(newLogin.ok, newLogin.error);

  await deviceOne.close();
  await deviceTwo.close();
  await resetClient.close();
});

test("восстановление не раскрывает существование email", async t => {
  const { url, db, sentEmails } = await setup(t);

  db.prepare(
    "UPDATE users SET email = ?, email_verified_at = ? WHERE login = ?"
  ).run("alice@example.com", Date.now(), "alice");

  const c = await client(url, "https://xm.avorerxml.ru");

  const known = await c.req("forgotPasswordStart", {
    email: "alice@example.com"
  });
  const unknown = await c.req("forgotPasswordStart", {
    email: "nobody@example.com"
  });

  assert.ok(known.ok, known.error);
  assert.ok(unknown.ok, unknown.error);
  assert.deepStrictEqual(
    Object.keys(unknown).filter(key => key !== "type" && key !== "rid" && key !== "ok").sort(),
    Object.keys(known).filter(key => key !== "type" && key !== "rid" && key !== "ok").sort()
  );
  assert.strictEqual(known.expiresIn, unknown.expiresIn);
  assert.strictEqual(known.resendAfter, unknown.resendAfter);
  assert.ok(known.challengeId);
  assert.ok(unknown.challengeId);
  assert.notStrictEqual(known.challengeId, unknown.challengeId);
  assert.strictEqual(sentEmails.length, 1);
  assert.strictEqual(sentEmails[0].to, "alice@example.com");

  const fakeReset = await c.req("forgotPasswordReset", {
    challengeId: unknown.challengeId,
    code: "000000",
    newPassword: "attacker-password"
  });
  assert.ok(!fakeReset.ok);
  assert.strictEqual(fakeReset.code, "invalid_code");

  assert.ok(
    await (async () => {
      const row = db.prepare("SELECT password FROM users WHERE login = ?").get("alice");
      const login = await (await client(url)).req("login", {
        login: "alice",
        password: "password-alice"
      });
      return login.ok && row.password;
    })()
  );

  await c.close();
});

test("подбор пароля ограничен даже параллельными соединениями", async t => {
  const { url } = await setup(t);
  const clients = await Promise.all(Array.from({ length: 12 }, () => client(url)));
  const replies = await Promise.all(clients.map(c => c.req("login", { login: "alice", password: "wrong-password" })));
  assert.strictEqual(replies.filter(r => r.error === "Неверный логин или пароль.").length, 5);
});


test("Push-команды требуют входа и конфигурация без VAPID отключена", async t => {
  const { url } = await setup(t);
  const anonymous = await client(url);
  const alice = await signIn(url, "alice");

  assert.strictEqual((await anonymous.req("pushConfig")).code, "auth");
  assert.strictEqual((await anonymous.req("pushSubscribe", {
    subscription: {}
  })).code, "auth");

  const config = await alice.req("pushConfig");
  assert.ok(config.ok, config.error);
  assert.strictEqual(config.enabled, false);
  assert.strictEqual(config.publicKey, null);
});

test("Push-подписки: владелец, проверка данных, лимит и удаление", async t => {
  const { url, db } = await setup(t, null, {
    publicKey: testVapidKeys.publicKey,
    privateKey: testVapidKeys.privateKey,
    sendPush: async () => {}
  });
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");

  const makeSubscription = endpoint => ({
    endpoint,
    keys: testPushKeys
  });

  const firstEndpoint = "https://fcm.googleapis.com/fcm/send/device-0";
  const first = await bob.req("pushSubscribe", {
    subscription: makeSubscription(firstEndpoint)
  });
  assert.ok(first.ok, first.error);
  assert.strictEqual(first.subscribed, true);

  const config = await bob.req("pushConfig");
  assert.strictEqual(config.enabled, true);
  assert.strictEqual(config.publicKey, testVapidKeys.publicKey);

  const foreign = await alice.req("pushSubscribe", {
    subscription: makeSubscription(firstEndpoint)
  });
  assert.strictEqual(foreign.ok, false);

  const invalid = await bob.req("pushSubscribe", {
    subscription: {
      endpoint: "http://127.0.0.1/private",
      keys: testPushKeys
    }
  });
  assert.strictEqual(invalid.ok, false);

  for (let i = 1; i < 10; i++) {
    const result = await bob.req("pushSubscribe", {
      subscription: makeSubscription(
        `https://fcm.googleapis.com/fcm/send/device-${i}`
      )
    });
    assert.ok(result.ok, result.error);
  }

  const overLimit = await bob.req("pushSubscribe", {
    subscription: makeSubscription(
      "https://fcm.googleapis.com/fcm/send/device-10"
    )
  });
  // сверх лимита подписка принимается, а самая давняя вытесняется: мёртвые устройства не должны блокировать новые
  assert.ok(overLimit.ok, overLimit.error);
  const owned = db.prepare("SELECT endpoint FROM push_subscriptions WHERE user_id = (SELECT id FROM users WHERE login = 'bob')").all().map(r => r.endpoint);
  assert.strictEqual(owned.length, 10);
  assert.ok(!owned.includes("https://fcm.googleapis.com/fcm/send/device-0"));
  assert.ok(owned.includes("https://fcm.googleapis.com/fcm/send/device-10"));

  const wrongOwner = await alice.req("pushUnsubscribe", {
    endpoint: firstEndpoint
  });
  assert.ok(wrongOwner.ok, wrongOwner.error);
  assert.strictEqual(wrongOwner.unsubscribed, false);

  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = (SELECT id FROM users WHERE login = 'bob')").get().n,
    10
  );

  const removed = await bob.req("pushUnsubscribe", {
    endpoint: "https://fcm.googleapis.com/fcm/send/device-10"   // device-0 к этому моменту вытеснен лимитом
  });
  assert.ok(removed.ok, removed.error);
  assert.strictEqual(removed.unsubscribed, true);
});

test("FCM-токены регистрируются на аккаунте и получают push без текста по умолчанию", async t => {
  const deliveries = [];
  const { url, db } = await setup(t, null, {
    fcmSend: async (token, message) => deliveries.push({ token, message })
  });
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const token = "fcm_registration_token_12345678901234567890";

  const anonymous = await client(url);
  assert.strictEqual((await anonymous.req("fcmSubscribe", { token })).code, "auth");

  const subscribed = await bob.req("fcmSubscribe", { token, platform: "android" });
  assert.ok(subscribed.ok, subscribed.error);
  assert.strictEqual(subscribed.subscribed, true);
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM fcm_tokens WHERE user_id = (SELECT id FROM users WHERE login = 'bob')").get().n,
    1
  );

  const invalid = await bob.req("fcmSubscribe", { token: "bad token with spaces" });
  assert.strictEqual(invalid.ok, false);

  const dm = await alice.req("openDm", { login: "bob" });
  const sent = await alice.req("send", {
    chatId: dm.chat.id,
    text: "СЕКРЕТНЫЙ ТЕКСТ СООБЩЕНИЯ"
  });
  assert.ok(sent.ok, sent.error);
  await pause();

  assert.strictEqual(deliveries.length, 1);
  assert.strictEqual(deliveries[0].token, token);
  assert.deepStrictEqual(deliveries[0].message.notification, {
    title: "alice",
    body: "Новое сообщение"
  });
  assert.strictEqual(deliveries[0].message.data.chatId, String(dm.chat.id));
  assert.ok(!JSON.stringify(deliveries).includes("СЕКРЕТНЫЙ ТЕКСТ"));
  assert.strictEqual(deliveries[0].message.silent, false);

  // тумблер «Звук» на телефоне: токен помечается «без звука», и сервер выбирает тихий канал
  const muted = await bob.req("fcmSubscribe", { token, platform: "android", silent: true });
  assert.ok(muted.ok, muted.error);
  await alice.req("send", { chatId: dm.chat.id, text: "ещё одно" });
  await pause();
  assert.strictEqual(deliveries.length, 2);
  assert.strictEqual(deliveries[1].message.silent, true);
  const unmuted = await bob.req("fcmSubscribe", { token, platform: "android" });
  assert.ok(unmuted.ok, unmuted.error);
  await alice.req("send", { chatId: dm.chat.id, text: "и ещё" });
  await pause();
  assert.strictEqual(deliveries[2].message.silent, false);

  const wrongOwner = await alice.req("fcmUnsubscribe", { token });
  assert.ok(wrongOwner.ok, wrongOwner.error);
  assert.strictEqual(wrongOwner.unsubscribed, false);
  const removed = await bob.req("fcmUnsubscribe", { token });
  assert.ok(removed.ok, removed.error);
  assert.strictEqual(removed.unsubscribed, true);
});

test("Push отправляется только получателю и не содержит текст сообщения", async t => {
  const deliveries = [];
  const { url } = await setup(t, null, {
    publicKey: testVapidKeys.publicKey,
    privateKey: testVapidKeys.privateKey,
    sendPush: async (subscription, payload) => {
      deliveries.push({
        endpoint: subscription.endpoint,
        payload: JSON.parse(payload)
      });
    }
  });

  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const carol = await signIn(url, "carol");

  for (const [user, endpoint] of [
    [alice, "https://fcm.googleapis.com/fcm/send/alice"],
    [bob, "https://fcm.googleapis.com/fcm/send/bob"],
    [carol, "https://fcm.googleapis.com/fcm/send/carol"]
  ]) {
    const result = await user.req("pushSubscribe", {
      subscription: {
        endpoint,
        keys: testPushKeys
      }
    });
    assert.ok(result.ok, result.error);
  }

  const dm = await alice.req("openDm", { login: "bob" });
  const sent = await alice.req("send", {
    chatId: dm.chat.id,
    text: "СЕКРЕТНЫЙ ТЕКСТ СООБЩЕНИЯ"
  });
  assert.ok(sent.ok, sent.error);

  await pause();

  assert.strictEqual(deliveries.length, 1);
  assert.strictEqual(
    deliveries[0].endpoint,
    "https://fcm.googleapis.com/fcm/send/bob"
  );
  assert.deepStrictEqual(deliveries[0].payload, {
    type: "message",
    chatId: dm.chat.id,
    senderName: "alice"
  });
  assert.ok(!JSON.stringify(deliveries).includes("СЕКРЕТНЫЙ ТЕКСТ"));

  assert.ok(bob.events.some(event =>
    event.type === "message" &&
    event.message.text === "СЕКРЕТНЫЙ ТЕКСТ СООБЩЕНИЯ"
  ));
  assert.strictEqual(
    carol.events.filter(event => event.type === "message").length,
    0
  );
});

test("устаревшая Push-подписка удаляется после ответа 410", async t => {
  const { url, db } = await setup(t, null, {
    publicKey: testVapidKeys.publicKey,
    privateKey: testVapidKeys.privateKey,
    sendPush: async () => {
      const error = new Error("Gone");
      error.statusCode = 410;
      throw error;
    }
  });

  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/expired",
    keys: testPushKeys
  };

  const registered = await bob.req("pushSubscribe", { subscription });
  assert.ok(registered.ok, registered.error);

  const dm = await alice.req("openDm", { login: "bob" });
  const sent = await alice.req("send", {
    chatId: dm.chat.id,
    text: "Обычная доставка"
  });
  assert.ok(sent.ok, sent.error);

  await pause();

  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get().n,
    0
  );
  assert.ok(bob.events.some(event =>
    event.type === "message" && event.message.text === "Обычная доставка"
  ));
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
  assert.strictEqual(c.events.filter(e => e.type === "message").length, 0);
  assert.strictEqual((await b.req("openDm", { login: "alice" })).messages.length, 1);
  for (const type of ["open", "history", "send"]) assert.strictEqual((await c.req(type, { chatId: dm.chat.id, text: "x" })).code, "no_chat");
});

test("список личных диалогов содержит только доступные пользователю чаты", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice"), b = await signIn(url, "bob"), c = await signIn(url, "carol");

  const initialDialogs = (await a.req("dialogs")).dialogs;
  assert.deepStrictEqual(initialDialogs.map(d => d.type), ["info", "favorites"]);
  assert.deepStrictEqual((await b.req("dialogs")).dialogs.map(d => d.type), ["info", "favorites"]);

  const dm = await a.req("openDm", { login: "bob" });
  const aDialogs = (await a.req("dialogs")).dialogs;
  const bDialogs = (await b.req("dialogs")).dialogs;
  const cDialogs = (await c.req("dialogs")).dialogs;

  assert.deepStrictEqual(aDialogs.filter(d => d.type === "dm").map(d => d.name), ["bob"]);
  assert.deepStrictEqual(bDialogs.filter(d => d.type === "dm").map(d => d.name), ["alice"]);
  assert.deepStrictEqual(cDialogs.map(d => d.type), ["info", "favorites"]);
  assert.strictEqual(aDialogs.find(d => d.type === "dm").id, dm.chat.id);
  assert.deepStrictEqual((await a.req("groups")).groups, []);
});

test("непрочитанные сообщения считаются отдельно и сбрасываются при открытии", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");

  const dm = await a.req("openDm", { login: "bob" });
  await a.req("send", { chatId: dm.chat.id, text: "личное сообщение" });
  await pause();

  let bDialogs = (await b.req("dialogs")).dialogs;
  assert.strictEqual(bDialogs.find(d => d.type === "dm").unread, 1);
  assert.strictEqual((await a.req("dialogs")).dialogs.find(d => d.type === "dm").unread, 0);

  const openedDm = await b.req("openDm", { login: "alice" });
  assert.strictEqual(openedDm.messages.length, 1);
  assert.strictEqual((await b.req("dialogs")).dialogs.find(d => d.type === "dm").unread, 0);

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

test("квитанции прочтения: личные сообщения, группы и события", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");

  const dm = await a.req("openDm", { login: "bob" });
  const dmSent = await a.req("send", { chatId: dm.chat.id, text: "личное сообщение" });

  assert.deepStrictEqual(dmSent.message.readBy, { count: 0, total: 1, readers: [], readTimes: {} });

  assert.strictEqual(
    (await b.req("read", { chatId: dm.chat.id })).ok,
    false,
    "нельзя отмечать прочтение без messageId"
  );
  assert.strictEqual(
    (await b.req("read", { chatId: dm.chat.id, messageId: String(dmSent.message.id) })).ok,
    false,
    "messageId должен быть числом"
  );

  await b.req("read", { chatId: dm.chat.id, messageId: dmSent.message.id });
  await pause();

  assert.ok(a.events.some(e => e.type === "read" && e.chatId === dm.chat.id &&
    e.login === "bob" && e.lastReadMessageId === dmSent.message.id));

  const dmHistory = await a.req("history", { chatId: dm.chat.id });
  assert.deepStrictEqual(dmHistory.messages[0].readBy.readers, ["bob"]);
  const firstReadAt = dmHistory.messages[0].readBy.readTimes.bob;
  assert.ok(Math.abs(firstReadAt - Date.now()) < 60000, "время просмотра сохраняется");
  assert.ok(a.events.some(e => e.type === "read" && e.login === "bob" && e.at === firstReadAt), "событие read несёт время");

  const eventCount = a.events.filter(e => e.type === "read" && e.chatId === dm.chat.id).length;
  await b.req("read", { chatId: dm.chat.id, messageId: dmSent.message.id });
  await pause();
  assert.strictEqual(
    a.events.filter(e => e.type === "read" && e.chatId === dm.chat.id).length,
    eventCount
  );

  const dmSent2 = await a.req("send", { chatId: dm.chat.id, text: "второе личное сообщение" });
  await b.req("read", { chatId: dm.chat.id, messageId: dmSent2.message.id });
  await pause();

  const backwardRead = await b.req("read", {
    chatId: dm.chat.id, messageId: dmSent.message.id
  });
  assert.strictEqual(backwardRead.lastReadMessageId, dmSent2.message.id,
    "отметка прочтения не должна перемещаться назад");

  const dmHistoryAfterBackward = await a.req("history", { chatId: dm.chat.id });
  assert.deepStrictEqual(dmHistoryAfterBackward.messages[1].readBy.readers, ["bob"]);
  assert.strictEqual(dmHistoryAfterBackward.messages[0].readBy.readTimes.bob, firstReadAt,
    "время просмотра первого сообщения не сдвигается вторым чтением");
  assert.ok(dmHistoryAfterBackward.messages[1].readBy.readTimes.bob >= firstReadAt);

  const group = await a.req("createGroup", { name: "Квитанции прочтения" });
  await a.req("invite", { chatId: group.chat.id, login: "bob" });
  await a.req("invite", { chatId: group.chat.id, login: "carol" });

  const groupSent = await a.req("send", {
    chatId: group.chat.id, text: "сообщение для группы"
  });
  assert.deepStrictEqual(groupSent.message.readBy, { count: 0, total: 2, readers: [], readTimes: {} });

  assert.strictEqual(
    (await b.req("read", { chatId: dm.chat.id, messageId: groupSent.message.id })).ok,
    false,
    "нельзя отмечать прочитанным сообщение из другого чата"
  );

  await b.req("read", { chatId: group.chat.id, messageId: groupSent.message.id });
  await pause();
  assert.ok(a.events.some(e => e.type === "read" && e.chatId === group.chat.id && e.login === "bob"));

  await c.req("read", { chatId: group.chat.id, messageId: groupSent.message.id });
  await pause();
  assert.ok(a.events.some(e => e.type === "read" && e.chatId === group.chat.id && e.login === "carol"));

  const groupHistory = await a.req("history", { chatId: group.chat.id });
  assert.deepStrictEqual(groupHistory.messages[0].readBy.readers, ["bob", "carol"]);
  assert.deepStrictEqual(Object.keys(groupHistory.messages[0].readBy.readTimes).sort(), ["bob", "carol"]);
});

test("собственное сообщение в личном чате удаляется у всех без tombstone", async t => {
  const { url, db } = await setup(t);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const bobSecondDevice = await signIn(url, "bob");

  const { chat } = await alice.req("openDm", { login: "bob" });
  await bob.req("openDm", { login: "alice" });

  const sent = await alice.req("send", {
    chatId: chat.id,
    text: "Сообщение, которое нужно удалить"
  });
  assert.ok(sent.ok, sent.error);
  await pause();

  const denied = await bob.req("deleteMessage", {
    chatId: chat.id,
    messageId: sent.message.id
  });
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.code, "not_message_owner");

  const deleted = await alice.req("deleteMessage", {
    chatId: chat.id,
    messageId: sent.message.id
  });
  assert.ok(deleted.ok, deleted.error);
  assert.strictEqual(deleted.deleted, true);
  assert.strictEqual(deleted.messageId, sent.message.id);
  await pause();

  for (const user of [alice, bob, bobSecondDevice]) {
    assert.ok(user.events.some(event =>
      event.type === "message_deleted" &&
      event.chatId === chat.id &&
      event.messageId === sent.message.id
    ), "каждое подключение участника должно получить событие удаления");
    const history = await user.req("history", { chatId: chat.id });
    assert.deepStrictEqual(history.messages, []);
  }

  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").get(sent.message.id).n,
    0,
    "сообщение должно быть физически удалено из SQLite"
  );
  assert.strictEqual((await bob.req("dialogs")).dialogs.find(d => d.type === "dm").lastMessage, "");
  
  const repeated = await alice.req("deleteMessage", {
    chatId: chat.id,
    messageId: sent.message.id
  });
  assert.strictEqual(repeated.ok, false);
  assert.strictEqual(repeated.code, "message_not_found");

  const invalid = await alice.req("deleteMessage", {
    chatId: chat.id,
    messageId: "не число"
  });
  assert.strictEqual(invalid.ok, false);
});

test("в группе участник удаляет только собственные сообщения", async t => {
  const { url, db } = await setup(t);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const carol = await signIn(url, "carol");

  const { chat } = await alice.req("createGroup", { name: "Удаление сообщений" });
  await alice.req("invite", { chatId: chat.id, login: "bob" });
  await alice.req("invite", { chatId: chat.id, login: "carol" });
  await bob.req("openGroup", { name: chat.name });
  await carol.req("openGroup", { name: chat.name });

  const sent = await bob.req("send", {
    chatId: chat.id,
    text: "Сообщение участника группы"
  });
  assert.ok(sent.ok, sent.error);
  await pause();

  const denied = await alice.req("deleteMessage", {
    chatId: chat.id,
    messageId: sent.message.id
  });
  assert.strictEqual(denied.ok, false);
  assert.strictEqual(denied.code, "not_message_owner");

  const deleted = await bob.req("deleteMessage", {
    chatId: chat.id,
    messageId: sent.message.id
  });
  assert.ok(deleted.ok, deleted.error);
  await pause();

  for (const user of [alice, bob, carol]) {
    assert.ok(user.events.some(event =>
      event.type === "message_deleted" &&
      event.chatId === chat.id &&
      event.messageId === sent.message.id
    ));
    assert.deepStrictEqual(
      (await user.req("history", { chatId: chat.id })).messages,
      []
    );
  }

  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE id = ?").get(sent.message.id).n,
    0
  );
});

test("удаление сообщения требует авторизации и членства в чате", async t => {
  const { url } = await setup(t);
  const anonymous = await client(url);
  const alice = await signIn(url, "alice");
  const carol = await signIn(url, "carol");
  const { chat } = await alice.req("openDm", { login: "bob" });
  const sent = await alice.req("send", { chatId: chat.id, text: "Проверка доступа" });

  assert.strictEqual(
    (await anonymous.req("deleteMessage", {
      chatId: chat.id,
      messageId: sent.message.id
    })).code,
    "auth"
  );
  assert.strictEqual(
    (await carol.req("deleteMessage", {
      chatId: chat.id,
      messageId: sent.message.id
    })).code,
    "no_chat"
  );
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

  assert.deepStrictEqual((await a.req("dialogs")).dialogs.filter(d => d.type === "dm"), []);
  assert.deepStrictEqual((await b.req("dialogs")).dialogs.filter(d => d.type === "dm"), []);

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

test("привязка и подтверждение email у существующего аккаунта", async t => {
  const { url, db, sentEmails } = await setup(t);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");

  const before = await alice.req("whoami");
  assert.ok(before.ok, before.error);
  assert.strictEqual(before.email, null);
  assert.strictEqual(before.emailVerified, false);

  const wrongPassword = await alice.req("emailChangeStart", {
    email: "Alice@Example.com",
    password: "wrong-password"
  });
  assert.ok(!wrongPassword.ok);
  assert.strictEqual(sentEmails.length, 0);

  const started = await alice.req("emailChangeStart", {
    email: "Alice@Example.com",
    password: "password-alice"
  });
  assert.ok(started.ok, started.error);
  assert.ok(started.challengeId);
  assert.strictEqual(sentEmails.length, 1);
  assert.strictEqual(sentEmails[0].to, "alice@example.com");

  let account = db.prepare(
    "SELECT email, email_verified_at FROM users WHERE login = 'alice'"
  ).get();
  assert.strictEqual(account.email, null);
  assert.strictEqual(account.email_verified_at, null);

  const code = sentEmails[0].text.match(/\b(\d{6})\b/)[1];

  const wrongCode = await alice.req("emailChangeVerify", {
    challengeId: started.challengeId,
    code: "000000"
  });
  assert.ok(!wrongCode.ok);

  account = db.prepare(
    "SELECT email, email_verified_at FROM users WHERE login = 'alice'"
  ).get();
  assert.strictEqual(account.email, null);
  assert.strictEqual(account.email_verified_at, null);

  const verified = await alice.req("emailChangeVerify", {
    challengeId: started.challengeId,
    code
  });
  assert.ok(verified.ok, verified.error);
  assert.strictEqual(verified.email, "alice@example.com");
  assert.strictEqual(verified.emailVerified, true);

  account = db.prepare(
    "SELECT email, email_verified_at FROM users WHERE login = 'alice'"
  ).get();
  assert.strictEqual(account.email, "alice@example.com");
  assert.ok(account.email_verified_at);

  const after = await alice.req("whoami");
  assert.strictEqual(after.email, "alice@example.com");
  assert.strictEqual(after.emailVerified, true);

  const duplicate = await bob.req("emailChangeStart", {
    email: "ALICE@example.com",
    password: "password-bob"
  });
  assert.ok(!duplicate.ok);
  assert.strictEqual(duplicate.code, "email_taken");
  assert.strictEqual(sentEmails.length, 1);
});

test("смена пароля через подтверждённый email отзывает остальные сеансы", async t => {
  const { url, db, sentEmails } = await setup(t);

  db.prepare(
    "UPDATE users SET email = ?, email_verified_at = ? WHERE login = ?"
  ).run("alice@example.com", Date.now(), "alice");

  const alice = await signIn(url, "alice");
  const other = await signIn(url, "alice");
  const bob = await signIn(url, "bob");

  const unavailable = await bob.req("passwordChangeStart", {
    password: "password-bob"
  });
  assert.ok(!unavailable.ok);
  assert.strictEqual(unavailable.code, "email_required");
  assert.strictEqual(sentEmails.length, 0);

  const started = await alice.req("passwordChangeStart", {
    password: "password-alice"
  });
  assert.ok(started.ok, started.error);
  assert.ok(started.challengeId);
  assert.strictEqual(sentEmails.length, 1);
  assert.strictEqual(sentEmails[0].to, "alice@example.com");

  const code = sentEmails[0].text.match(/\b(\d{6})\b/)[1];

  const wrongCode = await alice.req("passwordChangeVerify", {
    challengeId: started.challengeId,
    code: "000000",
    newPassword: "alice-new-password"
  });
  assert.ok(!wrongCode.ok);

  const verified = await alice.req("passwordChangeVerify", {
    challengeId: started.challengeId,
    code,
    newPassword: "alice-new-password"
  });
  assert.ok(verified.ok, verified.error);

  assert.ok((await alice.req("whoami")).ok, "Текущий сеанс должен сохраниться.");
  assert.strictEqual((await other.req("whoami")).code, "auth");

  const oldPassword = await client(url);
  const oldLogin = await oldPassword.req("login", {
    login: "alice",
    password: "password-alice"
  });
  assert.ok(!oldLogin.ok, "Старый пароль больше не должен подходить.");

  const newPassword = await client(url);
  const newLogin = await newPassword.req("login", {
    login: "alice",
    password: "alice-new-password"
  });
  assert.ok(newLogin.ok, newLogin.error);
});

test("повторная отправка кодов email и пароля отменяет предыдущие коды", async t => {
  const { url, db, sentEmails } = await setup(t);
  const alice = await signIn(url, "alice");

  const emailStart = await alice.req("emailChangeStart", {
    email: "alice@example.com",
    password: "password-alice"
  });
  assert.ok(emailStart.ok, emailStart.error);

  const anonymous = await client(url, "https://xm.avorerxml.ru");
  const anonymousResend = await anonymous.req("emailCodeResend", {
    challengeId: emailStart.challengeId
  });
  assert.strictEqual(anonymousResend.code, "auth");

  const earlyEmailResend = await alice.req("emailCodeResend", {
    challengeId: emailStart.challengeId
  });
  assert.strictEqual(earlyEmailResend.code, "cooldown");
  assert.strictEqual(sentEmails.length, 1);

  db.prepare("UPDATE email_challenges SET resend_after = 0 WHERE id = ?")
    .run(emailStart.challengeId);

  const emailResent = await alice.req("emailCodeResend", {
    challengeId: emailStart.challengeId
  });
  assert.ok(emailResent.ok, emailResent.error);
  assert.notStrictEqual(emailResent.challengeId, emailStart.challengeId);
  assert.strictEqual(sentEmails.length, 2);

  const oldEmailCode = sentEmails[0].text.match(/\b(\d{6})\b/)[1];
  const newEmailCode = sentEmails[1].text.match(/\b(\d{6})\b/)[1];

  const oldEmailAttempt = await alice.req("emailChangeVerify", {
    challengeId: emailStart.challengeId,
    code: oldEmailCode
  });
  assert.strictEqual(oldEmailAttempt.code, "invalid_challenge");

  const emailVerified = await alice.req("emailChangeVerify", {
    challengeId: emailResent.challengeId,
    code: newEmailCode
  });
  assert.ok(emailVerified.ok, emailVerified.error);
  assert.strictEqual(emailVerified.email, "alice@example.com");

  const passwordStart = await alice.req("passwordChangeStart", {
    password: "password-alice"
  });
  assert.ok(passwordStart.ok, passwordStart.error);

  db.prepare("UPDATE email_challenges SET resend_after = 0 WHERE id = ?")
    .run(passwordStart.challengeId);

  const passwordResent = await alice.req("emailCodeResend", {
    challengeId: passwordStart.challengeId
  });
  assert.ok(passwordResent.ok, passwordResent.error);
  assert.notStrictEqual(passwordResent.challengeId, passwordStart.challengeId);
  assert.strictEqual(sentEmails.length, 4);

  const oldPasswordCode = sentEmails[2].text.match(/\b(\d{6})\b/)[1];
  const newPasswordCode = sentEmails[3].text.match(/\b(\d{6})\b/)[1];

  const oldPasswordAttempt = await alice.req("passwordChangeVerify", {
    challengeId: passwordStart.challengeId,
    code: oldPasswordCode,
    newPassword: "alice-another-password"
  });
  assert.strictEqual(oldPasswordAttempt.code, "invalid_challenge");

  const passwordVerified = await alice.req("passwordChangeVerify", {
    challengeId: passwordResent.challengeId,
    code: newPasswordCode,
    newPassword: "alice-another-password"
  });
  assert.ok(passwordVerified.ok, passwordVerified.error);

  await anonymous.close();
});

test("смена логина и пароля, выход отзывает сеанс", async t => {
  const { url } = await setup(t);
  const observer = await signIn(url, "carol");
  const a = await signIn(url, "alice"), other = await signIn(url, "alice");
  assert.ok(!(await a.req("rename", { login: "bob", password: "password-alice" })).ok);
  assert.ok(!(await a.req("rename", { login: "alisa", password: "nope" })).ok);
  assert.ok((await a.req("rename", { login: "alisa", password: "password-alice" })).ok);
  assert.ok(observer.events.some(e =>
    e.type === "presence" && e.login === "alisa" && e.online === true
  ), "после смены логина остальные пользователи должны получить обновлённое presence");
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
  assert.match(created.url, /^https:\/\/xm\.avorerxml\.ru\/\?invite=[A-Za-z0-9_-]{43}$/);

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

test("resume на одном соединении корректно переключает присутствие пользователей", async t => {
  const { url } = await setup(t);
  const observer = await signIn(url, "carol");
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  await bob.close();

  const resumed = await alice.req("resume", { token: bob.token });
  assert.ok(resumed.ok, resumed.error);
  assert.strictEqual(resumed.login, "bob");

  await pause();

  assert.ok(observer.events.some(e =>
    e.type === "presence" && e.login === "alice" && e.online === false
  ), "при переключении Alice должна стать offline");
  assert.ok(observer.events.some(e =>
    e.type === "presence" && e.login === "bob" && e.online === true
  ), "при переключении Bob должен стать online");

  await alice.close();
  await pause();

  assert.ok(observer.events.some(e =>
    e.type === "presence" && e.login === "bob" && e.online === false
  ), "после закрытия соединения Bob должен стать offline");

  await bob.close();
  await observer.close();
});

test("присутствие: несколько устройств, lastSeen и события online/offline", async t => {
  const { url, db } = await setup(t);
  const observer = await signIn(url, "carol");
  const device1 = await signIn(url, "alice");
  const device2 = await signIn(url, "alice");

  const onlineEvent = observer.events.find(
    e => e.type === "presence" && e.login === "alice" && e.online === true
  );
  assert.ok(onlineEvent, "первый вход должен сообщить о появлении онлайн");

  await device1.close();
  await pause();

  const stillOnline = (await observer.req("users", { query: "alice" })).users
    .find(u => u.login === "alice");
  assert.strictEqual(stillOnline.online, true, "второе устройство удерживает статус онлайн");
  assert.strictEqual(db.prepare("SELECT last_seen FROM users WHERE login = 'alice'").get().last_seen, null);

  await device2.close();
  await pause();

  const offline = (await observer.req("users", { query: "alice" })).users
    .find(u => u.login === "alice");
  assert.strictEqual(offline.online, false);
  assert.ok(typeof offline.lastSeen === "number" && offline.lastSeen > 0);

  const offlineEvent = observer.events.findLast(
    e => e.type === "presence" && e.login === "alice" && e.online === false
  );
  assert.ok(offlineEvent, "последнее отключение должно сообщить offline");
  assert.strictEqual(offlineEvent.lastSeen, offline.lastSeen);

  await observer.close();
});

test("постоянная ссылка профиля: проверка без входа и открытие личного чата", async t => {
  const { url } = await setup(t);
  const anonymous = await client(url);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");

  const firstLink = await alice.req("profileLink");
  assert.ok(firstLink.ok, firstLink.error);
  assert.ok(firstLink.url);

  const profileToken = new URL(firstLink.url).searchParams.get("profile");
  assert.match(profileToken, /^[A-Za-z0-9_-]{43}$/);

  const secondLink = await alice.req("profileLink");
  assert.strictEqual(secondLink.url, firstLink.url);

  const preview = await anonymous.req("checkProfile", { token: profileToken });
  assert.ok(preview.ok, preview.error);
  assert.strictEqual(preview.profile.login, "alice");

  const opened = await bob.req("openProfile", { token: profileToken });
  assert.ok(opened.ok, opened.error);
  assert.strictEqual(opened.chat.name, "alice");

  const reopened = await bob.req("openProfile", { token: profileToken });
  assert.ok(reopened.ok, reopened.error);
  assert.strictEqual(reopened.chat.id, opened.chat.id);

  const self = await alice.req("openProfile", { token: profileToken });
  assert.strictEqual(self.ok, false);

  assert.strictEqual((await anonymous.req("profileLink")).code, "auth");
  assert.strictEqual((await anonymous.req("openProfile", { token: profileToken })).code, "auth");
  assert.strictEqual((await anonymous.req("checkProfile", { token: "invalid" })).code, "profile_invalid");
});


test("системные чаты создаются один раз, приватны и защищают Инфо канал", async t => {
  const pushes = [];
  const { url, db } = await setup(t, null, {
    publicKey: testVapidKeys.publicKey,
    privateKey: testVapidKeys.privateKey,
    sendPush: async (...args) => { pushes.push(args); }
  });
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const subscribed = await bob.req("pushSubscribe", {
    subscription: {
      endpoint: "https://fcm.googleapis.com/fcm/send/info-channel-test",
      keys: testPushKeys
    }
  });
  assert.ok(subscribed.ok, subscribed.error);

  ensureSystemChats(db);
  ensureSystemChats(db);

  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM system_chats WHERE kind = 'info'").get().n, 1);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM system_chats WHERE kind = 'favorites'").get().n, 3);

  const aliceDialogs = (await alice.req("dialogs")).dialogs;
  const info = aliceDialogs.find(chat => chat.type === "info");
  const favorites = aliceDialogs.find(chat => chat.type === "favorites");
  assert.ok(info && favorites);
  assert.strictEqual(info.canSend, false);
  assert.strictEqual(info.notificationsEnabled, false);
  assert.strictEqual((await alice.req("groups")).groups.length, 0);

  const чужиеИзбранные = await bob.req("open", { chatId: favorites.id });
  assert.strictEqual(чужиеИзбранные.code, "no_chat");

  const deniedSend = await alice.req("send", { chatId: info.id, text: "нельзя" });
  assert.strictEqual(deniedSend.code, "read_only");

  const inserted = db.prepare(
    "INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, NULL, ?, ?)"
  ).run(info.id, "Серверная публикация", Date.now());
  const infoWithUnread = (await alice.req("dialogs")).dialogs.find(chat => chat.type === "info");
  assert.strictEqual(infoWithUnread.unread, 1, "Новая публикация должна увеличивать счётчик непрочитанного.");
  assert.strictEqual(infoWithUnread.lastMessageId, Number(inserted.lastInsertRowid));

  const deniedDelete = await alice.req("deleteMessage", {
    chatId: info.id, messageId: Number(inserted.lastInsertRowid)
  });
  assert.strictEqual(deniedDelete.code, "read_only");

  const opened = await alice.req("open", { chatId: info.id });
  assert.strictEqual(opened.chat.type, "info");
  assert.strictEqual(opened.messages[0].text, "Серверная публикация");
  assert.strictEqual(
    (await alice.req("dialogs")).dialogs.find(chat => chat.type === "info").unread,
    0,
    "После открытия Инфо канала счётчик должен сбрасываться."
  );
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.ok(bob.events.some(event =>
    event.type === "message" && event.message.text === "Серверная публикация"
  ), "Новая публикация должна прийти подключённым пользователям.");
  assert.strictEqual(pushes.length, 0, "Инфо канал не должен отправлять Push.");
});

test("пересылка копирует сообщения с исходным автором и чатом", async t => {
  const { url, db } = await setup(t);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const dm = await alice.req("openDm", { login: "bob" });

  const first = await bob.req("send", { chatId: dm.chat.id, text: "Первое сообщение" });
  const second = await bob.req("send", { chatId: dm.chat.id, text: "Второе сообщение" });
  const favorites = (await alice.req("dialogs")).dialogs.find(chat => chat.type === "favorites");

  const forwarded = await alice.req("forwardMessages", {
    sourceChatId: dm.chat.id,
    messageIds: [second.message.id, first.message.id],
    targetChatId: favorites.id
  });
  assert.ok(forwarded.ok, forwarded.error);
  assert.deepStrictEqual(forwarded.messages.map(message => message.text), [
    "Первое сообщение", "Второе сообщение"
  ]);
  assert.deepStrictEqual(forwarded.messages[0].forwardedFrom, {
    login: "bob", chatName: "Личный чат"
  });
  assert.strictEqual(forwarded.messages[0].from, "alice");

  const group = await alice.req("createGroup", { name: "Пересылка тест" });
  await alice.req("invite", { chatId: group.chat.id, login: "bob" });
  const toGroup = await alice.req("forwardMessages", {
    sourceChatId: dm.chat.id,
    messageIds: [first.message.id],
    targetChatId: group.chat.id
  });
  assert.ok(toGroup.ok, toGroup.error);
  assert.strictEqual(toGroup.messages[0].forwardedFrom.login, "bob");

  const groupMessage = await bob.req("send", {
    chatId: group.chat.id, text: "Сообщение из группы"
  });
  const fromGroup = await alice.req("forwardMessages", {
    sourceChatId: group.chat.id,
    messageIds: [groupMessage.message.id],
    targetChatId: favorites.id
  });
  assert.ok(fromGroup.ok, fromGroup.error);
  assert.deepStrictEqual(fromGroup.messages[0].forwardedFrom, {
    login: "bob", chatName: group.chat.name
  });

  const info = (await alice.req("dialogs")).dialogs.find(chat => chat.type === "info");
  const deniedTarget = await alice.req("forwardMessages", {
    sourceChatId: dm.chat.id,
    messageIds: [first.message.id],
    targetChatId: info.id
  });
  assert.strictEqual(deniedTarget.code, "forward_forbidden");

  const deniedSource = await alice.req("forwardMessages", {
    sourceChatId: info.id,
    messageIds: [first.message.id],
    targetChatId: favorites.id
  });
  assert.strictEqual(deniedSource.code, "forward_forbidden");

  const removed = await bob.req("deleteMessage", {
    chatId: dm.chat.id, messageId: first.message.id
  });
  assert.ok(removed.ok, removed.error);
  const saved = await alice.req("history", { chatId: favorites.id });
  assert.deepStrictEqual(saved.messages.map(message => message.text), [
    "Первое сообщение", "Второе сообщение", "Сообщение из группы"
  ]);
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND forwarded_from_login = 'bob'")
      .get(favorites.id).n,
    3
  );
});

test("CLI публикует новость в Инфо канал через ту же базу", async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "avorerxm-channel-"));
  const database = path.join(directory, "test.db");
  try {
    const initial = openDb(database);
    initial.close();

    const added = spawnSync(process.execPath, [
      path.join(__dirname, "admin.js"), "add", "cliuser"
    ], {
      cwd: __dirname,
      input: "cliuser-password\ncliuser-password\n",
      encoding: "utf8",
      env: { ...process.env, XM_DB: database }
    });
    assert.strictEqual(added.status, 0, added.stderr || added.stdout);

    const posted = spawnSync(process.execPath, [
      path.join(__dirname, "admin.js"), "channel-post", "Проверка публикации"
    ], {
      cwd: __dirname,
      encoding: "utf8",
      env: { ...process.env, XM_DB: database }
    });
    assert.strictEqual(posted.status, 0, posted.stderr || posted.stdout);

    const check = openDb(database);
    const message = check.prepare(`SELECT m.text FROM messages m
      JOIN system_chats sc ON sc.chat_id = m.chat_id
      WHERE sc.kind = 'info' ORDER BY m.id DESC LIMIT 1`).get();
    assert.strictEqual(message.text, "Проверка публикации");
    const systems = check.prepare(`SELECT sc.kind, COUNT(*) AS n FROM system_chats sc
      JOIN members m ON m.chat_id = sc.chat_id
      JOIN users u ON u.id = m.user_id WHERE u.login = 'cliuser' GROUP BY sc.kind`).all();
    assert.deepStrictEqual(systems.map(row => row.kind).sort(), ["favorites", "info"]);
    check.close();
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("пересылка: не больше 50 сообщений за окно", async t => {
  const { url, db } = await setup(t);
  const alice = await signIn(url, "alice");
  const dm = await alice.req("openDm", { login: "bob" });
  const insert = db.prepare("INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, NULL, 'x', 1)");
  const ids = Array.from({ length: 30 }, () => Number(insert.run(dm.chat.id).lastInsertRowid));
  const favorites = (await alice.req("dialogs")).dialogs.find(chat => chat.type === "favorites");
  const forward = () => alice.req("forwardMessages", {
    sourceChatId: dm.chat.id, targetChatId: favorites.id, messageIds: ids
  });
  assert.ok((await forward()).ok);
  assert.strictEqual((await forward()).ok, false);
});

test("нельзя создать группу с названием системного чата", async t => {
  const { url } = await setup(t);
  const alice = await signIn(url, "alice");
  for (const name of ["Инфо канал", "ИНФОРМАЦИОННЫЙ   КАНАЛ", "Избранные", "избранное"]) {
    assert.strictEqual((await alice.req("createGroup", { name })).ok, false, name);
  }
});

test("resume продлевает сеанс, а истёкший сеанс по-прежнему отклоняется", async t => {
  const { db, url } = await setup(t);
  const a = await signIn(url, "alice");
  const hashOf = () => db.prepare("SELECT expires_at FROM sessions WHERE user_id = (SELECT id FROM users WHERE login = 'alice')").get().expires_at;
  const MONTH = 30 * 24 * 3600 * 1000;

  // сеанс почти истёк: вход по сохранённому токену должен продлить его на полный срок
  db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() + 2 * 24 * 3600 * 1000);
  const again = await client(url);
  assert.ok((await again.req("resume", { token: a.token })).ok);
  assert.ok(hashOf() > Date.now() + MONTH - 60 * 1000, "срок должен вырасти до ~30 дней");

  // свежий сеанс лишний раз не переписывается
  const before = hashOf();
  const third = await client(url);
  assert.ok((await third.req("resume", { token: a.token })).ok);
  assert.strictEqual(hashOf(), before);

  // уже истёкший сеанс не оживает
  db.prepare("UPDATE sessions SET expires_at = ?").run(Date.now() - 1000);
  const late = await client(url);
  const reply = await late.req("resume", { token: a.token });
  assert.ok(!reply.ok);
  assert.strictEqual(reply.code, "auth");
});

test("пересылка переносит фото и видео, а удаление оригинала их не ломает", async t => {
  const { url, db } = await setup(t);
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const dm = await alice.req("openDm", { login: "bob" });
  const favorites = (await alice.req("dialogs")).dialogs.find(chat => chat.type === "favorites");
  const bobId = db.prepare("SELECT id FROM users WHERE login = 'bob'").get().id;
  const now = Date.now();

  // фото без текста и фото с подписью от bob
  const media = db.prepare(`INSERT INTO media_files (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, status, created_at, updated_at)
    VALUES (?, ?, 'a.png', 'image', 'image/png', 10, 'ready', ?, ?)`);
  const m1 = Number(media.run(bobId, "k1", now, now).lastInsertRowid), m2 = Number(media.run(bobId, "k2", now, now).lastInsertRowid);
  const msg = db.prepare("INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, ?, ?, ?)");
  const only = Number(msg.run(dm.chat.id, bobId, "", now).lastInsertRowid);
  const withText = Number(msg.run(dm.chat.id, bobId, "Подпись", now + 1).lastInsertRowid);
  const link = db.prepare("INSERT INTO message_attachments (message_id, media_id, position, created_at) VALUES (?, ?, ?, ?)");
  link.run(only, m1, 0, now); link.run(withText, m2, 0, now);

  const forwarded = await alice.req("forwardMessages", { sourceChatId: dm.chat.id, messageIds: [only, withText], targetChatId: favorites.id });
  assert.ok(forwarded.ok, forwarded.error);
  assert.deepStrictEqual(forwarded.messages.map(m => m.attachments.map(a => a.id)), [[m1], [m2]]);
  assert.strictEqual(forwarded.messages[1].text, "Подпись");

  // в истории чата пересланные сообщения тоже с вложениями
  const history = await alice.req("history", { chatId: favorites.id });
  assert.ok(history.messages.every(m => m.attachments.length === 1));

  // bob удаляет оригинал: пересланная копия остаётся с файлом
  assert.ok((await bob.req("deleteMessage", { chatId: dm.chat.id, messageId: only })).ok);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM message_attachments WHERE media_id = ?").get(m1).n, 1);
  assert.ok(db.prepare("SELECT 1 FROM media_files WHERE id = ?").get(m1));
});


test("роли группы, настройки, ограничения отправки и передача владельца", async t => {
  const { url } = await setup(t);
  const alice = await signIn(url, "alice"), bob = await signIn(url, "bob"), carol = await signIn(url, "carol");
  const made = await alice.req("createGroup", { name: "Права группы" }), chatId = made.chat.id;
  assert.equal(made.chat.role, "owner");
  assert.ok((await alice.req("invite", { chatId, login: "bob" })).ok);
  assert.ok((await alice.req("invite", { chatId, login: "carol" })).ok);
  assert.equal((await bob.req("invite", { chatId, login: "carol" })).ok, false);
  assert.ok((await alice.req("setGroupRole", { chatId, login: "bob", role: "moderator" })).ok);
  assert.equal((await bob.req("updateGroupSettings", { chatId, adminsOnly: true })).code, "forbidden");
  assert.ok((await alice.req("updateGroupSettings", { chatId, adminsOnly: true })).ok);
  assert.equal((await carol.req("send", { chatId, text: "обычное сообщение" })).code, "admins_only");
  assert.ok((await bob.req("send", { chatId, text: "сообщение модератора" })).ok);
  const history = await alice.req("history", { chatId });
  assert.equal(history.messages.at(-1).senderRole, "moderator");
  const members = await carol.req("members", { chatId });
  assert.equal(members.members.find(x => x.login === "alice").role, "owner");
  assert.equal(members.members.find(x => x.login === "bob").role, "moderator");
  assert.equal(members.members.find(x => x.login === "carol").role, "member");
  assert.ok((await alice.req("setGroupRole", { chatId, login: "bob", role: "admin" })).ok);
  assert.equal((await bob.req("setGroupRole", { chatId, login: "carol", role: "admin" })).code, "forbidden");
  assert.ok((await bob.req("setGroupRole", { chatId, login: "carol", role: "moderator" })).ok);
  assert.ok((await alice.req("transferGroupOwnership", { chatId, login: "bob" })).ok);
  assert.ok((await alice.req("leave", { chatId })).ok);
  assert.ok((await bob.req("updateGroupSettings", { chatId, adminsOnly: false })).ok);
  assert.ok((await bob.req("removeGroupMember", { chatId, login: "carol" })).ok);
  assert.equal((await carol.req("send", { chatId, text: "после удаления" })).code, "no_chat");

  const second = await alice.req("createGroup", { name: "Автопередача владельца" });
  assert.ok((await alice.req("invite", { chatId: second.chat.id, login: "bob" })).ok);
  assert.ok((await alice.req("leave", { chatId: second.chat.id })).ok);
  const bobGroups = await bob.req("groups");
  assert.equal(bobGroups.groups.find(group => group.id === second.chat.id).role, "owner");
});

test("обычные участники приглашают только когда это включено; переключают владелец, администратор и модератор", async t => {
  const { url } = await setup(t);
  const alice = await signIn(url, "alice"), bob = await signIn(url, "bob"), carol = await signIn(url, "carol");
  const made = await alice.req("createGroup", { name: "Приглашения" }), chatId = made.chat.id;
  assert.strictEqual(made.chat.membersCanInvite, false);
  assert.ok((await alice.req("invite", { chatId, login: "bob" })).ok);
  assert.ok((await alice.req("invite", { chatId, login: "carol" })).ok);
  assert.ok((await alice.req("setGroupRole", { chatId, login: "carol", role: "moderator" })).ok);

  // по умолчанию обычный участник не может ни создать ссылку, ни добавить по нику
  assert.strictEqual((await bob.req("createInvite", { chatId })).code, "forbidden");
  assert.strictEqual((await bob.req("invite", { chatId, login: "alice" })).code, "forbidden");
  // обычный участник не может переключить настройку
  assert.strictEqual((await bob.req("updateGroupSettings", { chatId, membersCanInvite: true })).code, "forbidden");

  // модератор может переключить настройку, но не «писать могут только администраторы»
  assert.strictEqual((await carol.req("updateGroupSettings", { chatId, adminsOnly: true })).code, "forbidden");
  const on = await carol.req("updateGroupSettings", { chatId, membersCanInvite: true });
  assert.ok(on.ok, on.error);
  assert.deepStrictEqual([on.adminsOnly, on.membersCanInvite], [false, true]);
  // отказ по одному из полей ничего не записывает
  assert.strictEqual((await carol.req("updateGroupSettings", { chatId, adminsOnly: true, membersCanInvite: false })).code, "forbidden");
  assert.strictEqual((await alice.req("members", { chatId })).membersCanInvite, true);

  // событие приходит всем участникам с актуальной настройкой
  await pause();
  const event = bob.events.filter(e => e.type === "group_updated").pop();
  assert.strictEqual(event.chat.membersCanInvite, true);
  assert.strictEqual(event.chat.role, "member");
  assert.strictEqual((await bob.req("groups")).groups.find(g => g.id === chatId).membersCanInvite, true);

  // теперь обычный участник создаёт ссылку и добавляет по нику, но список ссылок и отзыв остаются за администраторами
  const link = await bob.req("createInvite", { chatId });
  assert.ok(link.ok, link.error);
  assert.strictEqual((await bob.req("listInvites", { chatId })).code, "forbidden");
  assert.strictEqual((await bob.req("revokeInvite", { chatId, inviteId: 1 })).code, "forbidden");
  assert.strictEqual((await bob.req("setGroupRole", { chatId, login: "carol", role: "member" })).code, "forbidden");

  // выключили — права снова нет
  assert.ok((await alice.req("updateGroupSettings", { chatId, membersCanInvite: false })).ok);
  assert.strictEqual((await bob.req("createInvite", { chatId })).code, "forbidden");

  // неверный тип и пустой запрос
  assert.ok(!(await alice.req("updateGroupSettings", { chatId, membersCanInvite: "yes" })).ok);
  assert.ok(!(await alice.req("updateGroupSettings", { chatId })).ok);
});

test("добавление по нику обычным участником работает при включённой настройке", async t => {
  const { url, db } = await setup(t);
  db.prepare("INSERT INTO users (login, password, created_at) VALUES ('dave', 'x', ?)").run(Date.now());
  const alice = await signIn(url, "alice"), bob = await signIn(url, "bob");
  const chatId = (await alice.req("createGroup", { name: "По нику" })).chat.id;
  assert.ok((await alice.req("invite", { chatId, login: "bob" })).ok);
  assert.strictEqual((await bob.req("invite", { chatId, login: "dave" })).code, "forbidden");
  assert.ok((await alice.req("updateGroupSettings", { chatId, membersCanInvite: true })).ok);
  assert.ok((await bob.req("invite", { chatId, login: "dave" })).ok);
  assert.ok((await alice.req("members", { chatId })).members.some(m => m.login === "dave"));
});

test("миграция добавляет столбец members_can_invite в старую базу", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "avorerxm-migrate-")), "old.db");
  let db = openDb(file);
  db.exec("ALTER TABLE group_settings DROP COLUMN members_can_invite");
  db.prepare("INSERT INTO chats (type, name) VALUES ('group', 'Старая')").run();
  db.prepare("INSERT INTO group_settings (chat_id, admins_only, updated_at) VALUES (1, 1, 1)").run();
  db.close();
  db = openDb(file);
  const row = db.prepare("SELECT admins_only, members_can_invite FROM group_settings WHERE chat_id = 1").get();
  assert.deepStrictEqual([row.admins_only, row.members_can_invite], [1, 0]);
  db.close();
  fs.rmSync(path.dirname(file), { recursive: true, force: true });
});


test("локальный ИИ — отдельный аккаунт, очередь заданий и ответы через защищённый мост", async t => {
  const { db, url } = await setup(t);
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const botHash = await hashPassword(crypto.randomBytes(32).toString("hex"));
  const botId = Number(db.prepare(
    "INSERT INTO users (login, password, created_at, account_type) VALUES ('axmlai', ?, ?, 'ai')"
  ).run(botHash, Date.now()).lastInsertRowid);
  db.prepare("INSERT INTO ai_bridge_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)")
    .run(botId, tokenHash, Date.now());

  ensureSystemChats(db);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM members m JOIN system_chats s ON s.chat_id = m.chat_id WHERE m.user_id = ?").get(botId).n, 0);

  const alice = await client(url);
  const login = await alice.req("login", { login: "alice", password: "password-alice" });
  assert.ok(login.ok, login.error);

  const botClient = await client(url);
  const blockedBotLogin = await botClient.req("login", { login: "axmlai", password: "not-the-random-password" });
  assert.strictEqual(blockedBotLogin.ok, false);
  await botClient.close();

  const found = await alice.req("users", { query: "axmlai" });
  assert.ok(found.users.some(user => user.login === "axmlai"));

  const opened = await alice.req("openDm", { login: "axmlai" });
  assert.ok(opened.ok, opened.error);
  assert.strictEqual(opened.chat.aiOnline, false, "пока мост не опрашивал сервер, ИИ не в сети");
  const base0 = "http://127.0.0.1:" + new URL(url).port;
  await fetch(base0 + "/ai/next", { headers: { Authorization: "Bearer " + token } });
  const reopened = await alice.req("openDm", { login: "axmlai" });
  assert.strictEqual(reopened.chat.aiOnline, true, "после опроса моста ИИ в сети");
  const sent = await alice.req("send", { chatId: opened.chat.id, text: "Привет, локальный ИИ!" });
  assert.ok(sent.ok, sent.error);
  await pause();
  assert.ok(alice.events.some(e => e.type === "typing" && e.chatId === opened.chat.id && e.login === "axmlai"), "ИИ «печатает», пока мост на связи");
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM ai_jobs WHERE chat_id = ?").get(opened.chat.id).n, 1);

  const base = "http://127.0.0.1:" + new URL(url).port;
  const unauthorized = await fetch(base + "/ai/next");
  assert.strictEqual(unauthorized.status, 401);

  const claimed = await fetch(base + "/ai/next", { headers: { Authorization: "Bearer " + token } });
  assert.strictEqual(claimed.status, 200);
  const payload = await claimed.json();
  assert.ok(payload.job);
  assert.strictEqual(payload.job.messages[payload.job.messages.length - 1].content, "Привет, локальный ИИ!");
  assert.strictEqual(payload.job.messages[payload.job.messages.length - 1].role, "user");

  const posted = await fetch(base + "/ai/reply", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ jobId: payload.job.id, text: "Привет! Я работаю локально." })
  });
  assert.strictEqual(posted.status, 200);
  const result = await posted.json();
  assert.ok(result.ok);

  const history = await alice.req("open", { chatId: opened.chat.id });
  assert.ok(history.messages.some(message => message.from === "axmlai" && message.text === "Привет! Я работаю локально."));
  assert.strictEqual(db.prepare("SELECT status FROM ai_jobs WHERE id = ?").get(payload.job.id).status, "done");

  db.prepare("UPDATE ai_bridge_tokens SET revoked_at = ? WHERE user_id = ?").run(Date.now(), botId);
  const revoked = await fetch(base + "/ai/next", { headers: { Authorization: "Bearer " + token } });
  assert.strictEqual(revoked.status, 401);
  await alice.close();
});

test("Push не отправляется тому, кто сейчас смотрит этот чат", async t => {
  const deliveries = [];
  const { url } = await setup(t, null, {
    publicKey: testVapidKeys.publicKey,
    privateKey: testVapidKeys.privateKey,
    sendPush: async (subscription, payload) => { deliveries.push(JSON.parse(payload).chatId + ":" + subscription.endpoint); }
  });
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  const carol = await signIn(url, "carol");
  for (const [user, name] of [[bob, "bob"], [carol, "carol"]]) {
    assert.ok((await user.req("pushSubscribe", { subscription: { endpoint: "https://fcm.googleapis.com/fcm/send/" + name, keys: testPushKeys } })).ok);
  }
  const dm = await alice.req("openDm", { login: "bob" });
  const group = await alice.req("createGroup", { name: "Группа" });
  assert.ok(group.ok, group.error);
  await alice.req("invite", { chatId: group.chat.id, login: "bob" });

  // чужой или несуществующий чат отметить нельзя
  assert.strictEqual((await carol.req("viewChat", { chatId: dm.chat.id })).ok, false);

  // bob смотрит диалог: пуша по нему нет, по другому чату есть
  assert.ok((await bob.req("viewChat", { chatId: dm.chat.id })).ok);
  await alice.req("send", { chatId: dm.chat.id, text: "раз" });
  await alice.req("send", { chatId: group.chat.id, text: "два" });
  await pause();
  assert.deepStrictEqual(deliveries, [group.chat.id + ":https://fcm.googleapis.com/fcm/send/bob"]);

  // bob ушёл из чата (chatId: null) — пуши снова идут
  assert.ok((await bob.req("viewChat", { chatId: null })).ok);
  await alice.req("send", { chatId: dm.chat.id, text: "три" });
  await pause();
  assert.strictEqual(deliveries.length, 2);

  // отметка протухает, если клиент перестал её обновлять
  assert.ok((await bob.req("viewChat", { chatId: dm.chat.id })).ok);
  const realNow = Date.now;
  Date.now = () => realNow() + 5 * 60 * 1000;
  t.after(() => { Date.now = realNow; });
  await alice.req("send", { chatId: dm.chat.id, text: "четыре" });
  await pause();
  assert.strictEqual(deliveries.length, 3);
});

test("checkInvite отдаёт ссылку на аватарку группы только когда она есть", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const chat = (await a.req("createGroup", { name: "Avatar Invite" })).chat;
  const token = new URL((await a.req("createInvite", { chatId: chat.id })).url).searchParams.get("invite");
  assert.strictEqual((await b.req("checkInvite", { token })).chat.avatarUrl, null);

  const media = Number(db.prepare(`INSERT INTO media_files (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, status, created_at, updated_at)
    VALUES (1, 'group-avatars/x.png', 'x.png', 'image', 'image/png', 10, 'ready', 1, 1)`).run().lastInsertRowid);
  db.prepare("INSERT INTO group_avatars (chat_id, media_id, updated_at) VALUES (?, ?, 1)").run(chat.id, media);
  const preview = await b.req("checkInvite", { token });
  assert.strictEqual(preview.chat.avatarUrl, "/media/group-avatar/" + chat.id + "?v=" + media + "&invite=" + token);
});

test("по действующей ссылке-приглашению аватарку группы видно до вступления, но не изменить", async t => {
  const db = openDb(":memory:");
  for (const login of ["alice", "bob"]) {
    db.prepare("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)").run(login, await hashPassword("password-" + login), Date.now());
  }
  const mediaDir = fs.mkdtempSync(path.join(os.tmpdir(), "avorerxm-invite-avatar-"));
  const app = createServer({ db, mediaDir, allowedOrigins: [ORIGIN], emailCodeSecret: "test-only-email-code-secret", sendEmail: async () => {} });
  await new Promise(done => app.server.listen(0, "127.0.0.1", done));
  t.after(() => { app.close(); fs.rmSync(mediaDir, { recursive: true, force: true }); });
  const port = app.server.address().port, url = "ws://127.0.0.1:" + port + "/ws", http = path => "http://127.0.0.1:" + port + path;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p1sAAAAASUVORK5CYII=", "base64");
  const call = (path, token, options = {}) => fetch(http(path), { ...options, headers: { Origin: ORIGIN, Authorization: "Bearer " + token } });

  const alice = await signIn(url, "alice"), bob = await signIn(url, "bob");
  const chat = (await alice.req("createGroup", { name: "Invite Avatar" })).chat;
  const token = new URL((await alice.req("createInvite", { chatId: chat.id })).url).searchParams.get("invite");
  assert.strictEqual((await alice.req("checkInvite", { token })).chat.avatarUrl, null);

  assert.strictEqual((await call("/media/group-avatar/" + chat.id, alice.token, { method: "POST", body: png })).status, 201);
  const preview = await bob.req("checkInvite", { token });
  assert.ok(preview.ok, preview.error);
  assert.match(preview.chat.avatarUrl, new RegExp("^/media/group-avatar/" + chat.id + "\\?v=\\d+&invite=" + token + "$"));

  const seen = await call(preview.chat.avatarUrl, bob.token);
  assert.strictEqual(seen.status, 200);
  assert.deepStrictEqual(Buffer.from(await seen.arrayBuffer()), png);

  assert.strictEqual((await call("/media/group-avatar/" + chat.id, bob.token)).status, 404, "без ссылки посторонний аватарку не видит");
  assert.strictEqual((await call("/media/group-avatar/" + chat.id + "?invite=" + "A".repeat(43), bob.token)).status, 404, "чужой токен не подходит");
  assert.strictEqual((await call(preview.chat.avatarUrl, bob.token, { method: "POST", body: png })).status, 404, "записывать по ссылке нельзя");
  assert.strictEqual((await call(preview.chat.avatarUrl, bob.token, { method: "DELETE" })).status, 404, "удалять по ссылке нельзя");

  const other = (await alice.req("createGroup", { name: "Other Group" })).chat;
  assert.strictEqual((await call("/media/group-avatar/" + other.id + "?invite=" + token, bob.token)).status, 404, "ссылка действует только на свою группу");

  const listed = await alice.req("listInvites", { chatId: chat.id });
  assert.ok((await alice.req("revokeInvite", { chatId: chat.id, inviteId: listed.invites[0].id })).ok);
  assert.strictEqual((await call(preview.chat.avatarUrl, bob.token)).status, 404, "отозванная ссылка аватар не открывает");
});

test("ответ на голосовое сообщение и файл: в цитате указан тип voice или file", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const { chat } = await a.req("openDm", { login: "bob" });
  await b.req("openDm", { login: "alice" });
  const owner = db.prepare("SELECT id FROM users WHERE login = 'alice'").get().id;
  function media(name, mime) {
    const now = Date.now();
    return Number(db.prepare(`INSERT INTO media_files (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, width, height, status, created_at, updated_at)
      VALUES (?, ?, ?, 'file', ?, 10, ?, NULL, NULL, 'ready', ?, ?)`).run(owner, "files/" + name + ".bin", name, mime, "a".repeat(63) + String(name.length % 10), now, now).lastInsertRowid);
  }
  const voice = await a.req("send", { chatId: chat.id, text: "", attachmentIds: [media("voice_5.webm", "video/webm")] });
  assert.ok(voice.ok, voice.error);
  const file = await a.req("send", { chatId: chat.id, text: "", attachmentIds: [media("report.pdf", "application/pdf")] });
  assert.ok(file.ok, file.error);
  const r1 = await b.req("send", { chatId: chat.id, text: "ответ", replyTo: voice.message.id });
  assert.strictEqual(r1.message.replyTo.mediaType, "voice");
  const r2 = await b.req("send", { chatId: chat.id, text: "ответ", replyTo: file.message.id });
  assert.strictEqual(r2.message.replyTo.mediaType, "file");
});

test("голосовое сообщение: отметка прослушивания у автора пропадает только после чужого прослушивания", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");
  const { chat } = await a.req("openDm", { login: "bob" });
  await b.req("openDm", { login: "alice" });
  const owner = db.prepare("SELECT id FROM users WHERE login = 'alice'").get().id;
  function media(name) {
    const now = Date.now();
    return Number(db.prepare(`INSERT INTO media_files (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, width, height, status, created_at, updated_at)
      VALUES (?, ?, ?, 'file', 'video/webm', 10, ?, NULL, NULL, 'ready', ?, ?)`).run(owner, "files/" + name + ".bin", name, "b".repeat(63) + String(name.length % 10), now, now).lastInsertRowid);
  }
  const voice = await a.req("send", { chatId: chat.id, text: "", attachmentIds: [media("voice_3.webm")] });
  const plain = await a.req("send", { chatId: chat.id, text: "", attachmentIds: [media("report.pdf")] });
  assert.ok(voice.ok && plain.ok);
  // автор слушает своё — не считается
  const own = await a.req("voicePlayed", { chatId: chat.id, messageId: voice.message.id });
  assert.ok(own.ok); assert.strictEqual(own.counted, false);
  assert.strictEqual((await a.req("history", { chatId: chat.id })).messages.find(m => m.id === voice.message.id).voiceListenedBy, undefined);
  // не голосовое и чужой чат
  assert.strictEqual((await b.req("voicePlayed", { chatId: chat.id, messageId: plain.message.id })).ok, false);
  assert.strictEqual((await c.req("voicePlayed", { chatId: chat.id, messageId: voice.message.id })).ok, false);
  assert.strictEqual((await b.req("voicePlayed", { chatId: chat.id, messageId: "1" })).ok, false);
  // собеседник слушает: событие автору и самому слушателю, повтор не дублируется
  const first = await b.req("voicePlayed", { chatId: chat.id, messageId: voice.message.id });
  assert.ok(first.ok); assert.strictEqual(first.counted, true);
  await pause();
  const ev = a.events.find(e => e.type === "voicePlayed");
  assert.ok(ev && ev.messageId === voice.message.id && ev.login === "bob");
  assert.ok(b.events.find(e => e.type === "voicePlayed"), "другие устройства слушателя тоже узнают");
  assert.strictEqual((await b.req("voicePlayed", { chatId: chat.id, messageId: voice.message.id })).counted, false);
  assert.strictEqual(a.events.filter(e => e.type === "voicePlayed").length, 1);
  const hist = await a.req("history", { chatId: chat.id });
  assert.deepStrictEqual(hist.messages.find(m => m.id === voice.message.id).voiceListenedBy, ["bob"]);
});

test("ответ на сообщение: цитата в истории и событиях, проверки, удалённый оригинал", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");
  const { chat } = await a.req("openDm", { login: "bob" });
  await b.req("openDm", { login: "alice" });

  const original = await a.req("send", { chatId: chat.id, text: "Первое сообщение" });
  assert.ok(original.ok, original.error);
  assert.strictEqual(original.message.replyTo, undefined);

  const reply = await b.req("send", { chatId: chat.id, text: "Ответ", replyTo: original.message.id });
  assert.ok(reply.ok, reply.error);
  assert.deepStrictEqual(reply.message.replyTo, { id: original.message.id, from: "alice", text: "Первое сообщение" });
  await pause();
  const delivered = a.events.find(e => e.type === "message" && e.message.id === reply.message.id);
  assert.ok(delivered && delivered.message.replyTo && delivered.message.replyTo.from === "alice", "собеседник получает ответ с цитатой");

  const history = await a.req("history", { chatId: chat.id });
  assert.strictEqual(history.messages.find(m => m.id === reply.message.id).replyTo.id, original.message.id);

  assert.strictEqual((await b.req("send", { chatId: chat.id, text: "x", replyTo: 999999 })).ok, false, "несуществующее сообщение");
  assert.strictEqual((await b.req("send", { chatId: chat.id, text: "x", replyTo: "1" })).ok, false, "id должен быть числом");

  const group = await a.req("createGroup", { name: "Ответы" });
  await a.req("invite", { chatId: group.chat.id, login: "bob" });
  assert.strictEqual((await a.req("send", { chatId: group.chat.id, text: "x", replyTo: original.message.id })).ok, false, "ответить на сообщение из другого чата нельзя");

  const long = await a.req("send", { chatId: chat.id, text: "Длинный ответ", replyTo: reply.message.id });
  assert.strictEqual(long.message.replyTo.from, "bob");

  assert.ok((await a.req("deleteMessage", { chatId: chat.id, messageId: original.message.id })).ok);
  const after = await b.req("history", { chatId: chat.id });
  assert.deepStrictEqual(after.messages.find(m => m.id === reply.message.id).replyTo, { id: original.message.id, deleted: true });
  assert.ok(c);
});

test("typing: рассылается остальным участникам, не сохраняется и ограничена по частоте", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");
  const { chat } = await a.req("openDm", { login: "bob" });
  await b.req("openDm", { login: "alice" });

  const first = await a.req("typing", { chatId: chat.id });
  assert.ok(first.ok, first.error);
  assert.strictEqual(first.sent, true);
  await pause();
  assert.ok(b.events.some(e => e.type === "typing" && e.chatId === chat.id && e.login === "alice"), "собеседник получает typing");
  assert.ok(!a.events.some(e => e.type === "typing"), "автору typing не приходит");
  assert.ok(!c.events.some(e => e.type === "typing"), "посторонним typing не приходит");

  const again = await a.req("typing", { chatId: chat.id });
  assert.strictEqual(again.sent, false, "слишком частые отметки отбрасываются");

  const foreign = await c.req("typing", { chatId: chat.id });
  assert.strictEqual(foreign.ok, false, "не участник чата");

  const group = await a.req("createGroup", { name: "Печатают" });
  await a.req("invite", { chatId: group.chat.id, login: "bob" });
  await a.req("invite", { chatId: group.chat.id, login: "carol" });
  await pause();
  const real = Date.now;
  Date.now = () => real() + 5000;
  t.after(() => { Date.now = real; });
  assert.ok((await a.req("typing", { chatId: group.chat.id })).ok);
  await pause();
  assert.ok(b.events.some(e => e.type === "typing" && e.chatId === group.chat.id), "участники группы получают typing");
  assert.ok(c.events.some(e => e.type === "typing" && e.chatId === group.chat.id));
});

test("реакции: одна на человека, замена, снятие, список в сообщениях и события", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const c = await signIn(url, "carol");
  const group = await a.req("createGroup", { name: "Реакции" });
  await a.req("invite", { chatId: group.chat.id, login: "bob" });
  await a.req("invite", { chatId: group.chat.id, login: "carol" });
  await pause();
  const sent = await a.req("send", { chatId: group.chat.id, text: "Привет всем" });
  const id = sent.message.id;
  assert.strictEqual(sent.message.reactions, undefined);

  const first = await b.req("react", { chatId: group.chat.id, messageId: id, emoji: "👍" });
  assert.ok(first.ok, first.error);
  assert.deepStrictEqual(first.reactions.map(r => [r.emoji, r.users.map(u => u.login)]), [["👍", ["bob"]]]);
  await pause();
  assert.ok(a.events.some(e => e.type === "reactions" && e.messageId === id && e.reactions[0].emoji === "👍"), "автор получает событие");
  assert.ok(c.events.some(e => e.type === "reactions" && e.messageId === id), "остальные участники получают событие");

  await c.req("react", { chatId: group.chat.id, messageId: id, emoji: "👍" });
  const heart = await a.req("react", { chatId: group.chat.id, messageId: id, emoji: "❤️" });
  assert.deepStrictEqual(heart.reactions.map(r => [r.emoji, r.users.length]), [["👍", 2], ["❤️", 1]], "популярные первыми");

  const replaced = await b.req("react", { chatId: group.chat.id, messageId: id, emoji: "🔥" });
  assert.deepStrictEqual(replaced.reactions.map(r => r.emoji).sort(), ["🔥", "👍", "❤️"].sort(), "новая реакция заменяет прежнюю");
  assert.strictEqual(replaced.reactions.find(r => r.emoji === "👍").users.length, 1);

  const toggled = await b.req("react", { chatId: group.chat.id, messageId: id, emoji: "🔥" });
  assert.ok(!toggled.reactions.some(r => r.emoji === "🔥"), "тот же смайл снимает реакцию");
  const cleared = await c.req("react", { chatId: group.chat.id, messageId: id, emoji: null });
  assert.ok(!cleared.reactions.some(r => r.users.some(u => u.login === "carol")));

  assert.strictEqual((await b.req("react", { chatId: group.chat.id, messageId: id, emoji: "abc" })).ok, false, "чужой смайл");
  assert.strictEqual((await b.req("react", { chatId: group.chat.id, messageId: 999999, emoji: "👍" })).ok, false, "нет сообщения");
  const dm = await a.req("openDm", { login: "bob" });
  const dmMessage = await a.req("send", { chatId: dm.chat.id, text: "личное" });
  assert.strictEqual((await c.req("react", { chatId: dm.chat.id, messageId: dmMessage.message.id, emoji: "👍" })).ok, false, "не участник чата");
  assert.strictEqual((await b.req("react", { chatId: group.chat.id, messageId: dmMessage.message.id, emoji: "👍" })).ok, false, "сообщение из другого чата");
  assert.ok((await b.req("react", { chatId: dm.chat.id, messageId: dmMessage.message.id, emoji: "😍" })).ok, "реакции работают и в личных чатах");

  const history = await c.req("history", { chatId: group.chat.id });
  const loaded = history.messages.find(m => m.id === id);
  assert.deepStrictEqual(loaded.reactions.map(r => r.emoji), ["❤️"], "реакции приходят в истории");
  assert.strictEqual(loaded.reactions[0].users[0].login, "alice");
  assert.ok(Number.isFinite(loaded.reactions[0].users[0].at));

  assert.ok((await a.req("deleteMessage", { chatId: group.chat.id, messageId: id })).ok);
});

test("Push: адреса Edge (WNS) и Safari принимаются, подделки нет", () => {
  const { validEndpoint } = require("./push");
  assert.ok(validEndpoint("https://wns2-par02p.notify.windows.com/w/?token=BQYAAA"));
  assert.ok(validEndpoint("https://web.push.apple.com/QAbc"));
  assert.ok(validEndpoint("https://updates.push.services.mozilla.com/wpush/v2/abc"));
  assert.ok(validEndpoint("https://fcm.googleapis.com/fcm/send/abc"));
  assert.ok(!validEndpoint("https://notify.windows.com.evil.example/w"));
  assert.ok(!validEndpoint("https://evilnotify.windows.com/w"));
  assert.ok(!validEndpoint("https://evil.example/push.apple.com"));
  assert.ok(!validEndpoint("http://wns2-par02p.notify.windows.com/w"));
});

test("настройки уведомлений: по умолчанию, категории, исключения, имя и текст в пуше", async t => {
  const deliveries = [];
  const { url } = await setup(t, null, {
    publicKey: testVapidKeys.publicKey,
    privateKey: testVapidKeys.privateKey,
    sendPush: async (subscription, payload, options) => { deliveries.push({ ...JSON.parse(payload), options }); }
  });
  const alice = await signIn(url, "alice");
  const bob = await signIn(url, "bob");
  assert.ok((await bob.req("pushSubscribe", { subscription: { endpoint: "https://wns2-par02p.notify.windows.com/w/bob", keys: testPushKeys } })).ok);
  const dm = await alice.req("openDm", { login: "bob" });
  const group = await alice.req("createGroup", { name: "Группа" });
  await alice.req("invite", { chatId: group.chat.id, login: "bob" });

  // по умолчанию: всё включено, имя видно, текста нет
  const initial = await bob.req("notifySettings");
  assert.deepStrictEqual(initial.settings, { enabled: true, dm: true, groups: true, showName: true, showText: false });
  assert.deepStrictEqual(initial.exceptions, []);
  await alice.req("send", { chatId: dm.chat.id, text: "секретный текст" });
  await pause();
  assert.strictEqual(deliveries.length, 1);
  assert.strictEqual(deliveries[0].senderName, "alice");
  assert.ok(!deliveries[0].text, "по умолчанию текста в пуше нет");
  assert.strictEqual(deliveries[0].options.urgency, "high");
  assert.ok(deliveries[0].options.TTL > 0);

  // «Текст» включён: предпросмотр приходит; в группе есть и название чата
  assert.ok((await bob.req("notifySettingsSet", { showText: true })).ok);
  await alice.req("send", { chatId: group.chat.id, text: "привет группе" });
  await pause();
  assert.strictEqual(deliveries[1].text, "привет группе");
  assert.strictEqual(deliveries[1].chatName, "Группа");

  // «Имя» выключено: ни отправителя, ни названия
  await bob.req("notifySettingsSet", { showName: false });
  await alice.req("send", { chatId: group.chat.id, text: "без имени" });
  await pause();
  assert.strictEqual(deliveries[2].senderName, "");
  assert.ok(!deliveries[2].chatName);

  // категория «Личные чаты» выключена: пуша из диалога нет, из группы есть
  await bob.req("notifySettingsSet", { showName: true, dm: false });
  await alice.req("send", { chatId: dm.chat.id, text: "тихо" });
  await alice.req("send", { chatId: group.chat.id, text: "громко" });
  await pause();
  assert.strictEqual(deliveries.length, 4);
  assert.strictEqual(deliveries[3].text, "громко");

  // исключение «включить» для диалога при выключенной категории
  const withException = await bob.req("notifyException", { chatId: dm.chat.id, mode: "on" });
  assert.ok(withException.ok, withException.error);
  assert.deepStrictEqual(withException.exceptions.map(e => [e.chatId, e.type, e.name, e.mode]), [[dm.chat.id, "dm", "alice", "on"]]);
  await alice.req("send", { chatId: dm.chat.id, text: "исключение" });
  await pause();
  assert.strictEqual(deliveries.length, 5);

  // исключение «выключить» для группы при включённой категории
  await bob.req("notifyException", { chatId: group.chat.id, mode: "off" });
  await alice.req("send", { chatId: group.chat.id, text: "молчу" });
  await pause();
  assert.strictEqual(deliveries.length, 5);

  // общий выключатель глушит всё, исключения остаются сохранёнными
  await bob.req("notifySettingsSet", { enabled: false });
  await alice.req("send", { chatId: dm.chat.id, text: "ничего" });
  await pause();
  assert.strictEqual(deliveries.length, 5);
  assert.strictEqual((await bob.req("notifySettings")).exceptions.length, 2);

  // исключение можно убрать; чужой чат и неверный режим отклоняются
  await bob.req("notifySettingsSet", { enabled: true });
  const removed = await bob.req("notifyException", { chatId: dm.chat.id, mode: null });
  assert.deepStrictEqual(removed.exceptions.map(e => e.chatId), [group.chat.id]);
  assert.strictEqual((await bob.req("notifyException", { chatId: dm.chat.id, mode: "maybe" })).ok, false);
  const carol = await signIn(url, "carol");
  assert.strictEqual((await carol.req("notifyException", { chatId: dm.chat.id, mode: "off" })).ok, false);
  // не-булевы значения игнорируются
  const ignored = await bob.req("notifySettingsSet", { dm: "нет", groups: 0 });
  assert.strictEqual(ignored.settings.dm, false);
  assert.strictEqual(ignored.settings.groups, true);
});

test("typing: kind voice и stop рассылаются, stop не ограничен по частоте; kind мусорный отбрасывается", async t => {
  const { url } = await setup(t);
  const a = await signIn(url, "alice");
  const b = await signIn(url, "bob");
  const { chat } = await a.req("openDm", { login: "bob" });
  await b.req("openDm", { login: "alice" });
  assert.ok((await a.req("typing", { chatId: chat.id, kind: "voice" })).ok);
  assert.strictEqual((await a.req("typing", { chatId: chat.id, kind: "stop" })).sent, true, "stop проходит сразу, без паузы");
  assert.ok((await a.req("typing", { chatId: chat.id, kind: "stop" })).sent);
  await pause();
  const got = b.events.filter(e => e.type === "typing" && e.chatId === chat.id);
  assert.deepStrictEqual(got.map(e => e.kind), ["voice", "stop", "stop"]);
  const real = Date.now;
  Date.now = () => real() + 5000;
  t.after(() => { Date.now = real; });
  assert.ok((await a.req("typing", { chatId: chat.id, kind: "<script>" })).ok);
  await pause();
  const last = b.events.filter(e => e.type === "typing").pop();
  assert.ok(!("kind" in last), "неизвестный kind превращается в обычную печать");
});

test("список чатов: голосовое сообщение подписано как «Голосовое сообщение», а не «Вложение»", async t => {
  const { url, db } = await setup(t);
  const a = await signIn(url, "alice");
  await signIn(url, "bob");
  const { chat } = await a.req("openDm", { login: "bob" });
  const owner = db.prepare("SELECT id FROM users WHERE login = 'alice'").get().id;
  function media(name) {
    const now = Date.now();
    return Number(db.prepare(`INSERT INTO media_files (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, width, height, status, created_at, updated_at)
      VALUES (?, ?, ?, 'file', 'audio/webm', 10, ?, NULL, NULL, 'ready', ?, ?)`).run(owner, "files/" + name + ".bin", name, "b".repeat(63) + String(name.length % 10), now, now).lastInsertRowid);
  }
  const voice = await a.req("send", { chatId: chat.id, text: "", attachmentIds: [media("voice_4.webm")] });
  assert.ok(voice.ok, voice.error);
  assert.strictEqual((await a.req("dialogs")).dialogs.find(d => d.type === "dm").lastMessage, "Голосовое сообщение");
  const file = await a.req("send", { chatId: chat.id, text: "", attachmentIds: [media("report.pdf")] });
  assert.ok(file.ok, file.error);
  assert.strictEqual((await a.req("dialogs")).dialogs.find(d => d.type === "dm").lastMessage, "", "обычный файл остаётся без подписи: клиент покажет «Вложение»");
  const text = await a.req("send", { chatId: chat.id, text: "привет" });
  assert.ok(text.ok);
  assert.strictEqual((await a.req("dialogs")).dialogs.find(d => d.type === "dm").lastMessage, "привет");
});
