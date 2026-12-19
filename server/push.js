const webPush = require("web-push");
const fs = require("node:fs");
const admin = require("firebase-admin");

const MAX_SUBSCRIPTIONS = 10;
const MAX_ENDPOINT_LENGTH = 2048;

function validEndpoint(value) {
  if (typeof value !== "string" || value.length > MAX_ENDPOINT_LENGTH) return false;

  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();

    if (url.protocol !== "https:" || url.username || url.password) return false;
    if (url.port && url.port !== "443") return false;

    // Edge и Windows отдают адреса вида wns2-par02p.notify.windows.com, Safari — web.push.apple.com
    // (и подобные поддомены), Firefox — updates.push.services.mozilla.com: проверяем и точное имя, и поддомен.
    return ["fcm.googleapis.com", "push.services.mozilla.com", "web.push.apple.com", "notify.windows.com"]
      .some(base => host === base) ||
      [".push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"]
        .some(suffix => host.endsWith(suffix) && host.length > suffix.length);
  } catch {
    return false;
  }
}

function validKey(value, expectedBytes) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return false;
  try {
    return Buffer.from(value, "base64url").length === expectedBytes;
  } catch {
    return false;
  }
}

function createPushService(db, {
  publicKey = process.env.VAPID_PUBLIC_KEY || "",
  privateKey = process.env.VAPID_PRIVATE_KEY || "",
  subject = process.env.VAPID_SUBJECT || "mailto:noreply@avorerxml.ru",
  sendPush = null,
  fcmSend = null,
  firebaseServiceAccountPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || ""
} = {}) {
  let sender = sendPush;
  const validSubject = typeof subject === "string" &&
    !/\s/.test(subject) &&
    (subject.startsWith("mailto:") || subject.startsWith("https://"));
  let enabled = validKey(publicKey, 65) &&
    validKey(privateKey, 32) &&
    validSubject;

  if (enabled && !sender) {
    try {
      webPush.setVapidDetails(subject, publicKey, privateKey);
      sender = webPush.sendNotification;
    } catch {
      enabled = false;
    }
  }

  let fcmSender = fcmSend;
  let fcmEnabled = typeof fcmSender === "function";

  if (!fcmSender && firebaseServiceAccountPath) {
    try {
      const serviceAccount = JSON.parse(fs.readFileSync(firebaseServiceAccountPath, "utf8"));
      const app = admin.apps.find(item => item.name === "avorerxml-fcm") ||
        admin.initializeApp({
          credential: admin.credential.cert(serviceAccount),
          projectId: serviceAccount.project_id
        }, "avorerxml-fcm");
      fcmSender = (token, message) => admin.messaging(app).send({
        token,
        notification: message.notification,
        data: message.data,
        android: {
          priority: "high",
          ttl: 86400000,
          // «без звука» выбирает само устройство (тумблер «Звук» в приложении): тихий канал создаёт приложение
          notification: message.silent
            ? { channelId: "avorerxml_messages_silent" }
            : { channelId: "avorerxml_messages", sound: "default" }
        }
      });
      fcmEnabled = true;
    } catch (error) {
      console.warn("FCM: сервисная учётная запись не загружена; мобильные push отключены.");
    }
  }

  const sql = text => db.prepare(text);

  function subscribe(userId, data) {
    const subscription = data?.subscription;
    const endpoint = subscription?.endpoint;
    const p256dh = subscription?.keys?.p256dh;
    const auth = subscription?.keys?.auth;

    if (!enabled) throw new Error("Push-уведомления не настроены.");
    if (!validEndpoint(endpoint)) throw new Error("Некорректный адрес Push-подписки.");
    if (!validKey(p256dh, 65) || !validKey(auth, 16)) {
      throw new Error("Некорректные ключи Push-подписки.");
    }

    const existing = sql(
      "SELECT user_id FROM push_subscriptions WHERE endpoint = ?"
    ).get(endpoint);

    if (existing && existing.user_id !== userId) {
      throw new Error("Эта Push-подписка уже принадлежит другому аккаунту.");
    }

    if (!existing) {
      const count = sql(
        "SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?"
      ).get(userId).n;

      if (count >= MAX_SUBSCRIPTIONS) {
        // Старые подписки обычно уже мёртвые (переустановка, очистка данных): вместо отказа вытесняем самые давние.
        sql(`DELETE FROM push_subscriptions WHERE endpoint IN (
               SELECT endpoint FROM push_subscriptions WHERE user_id = ?
               ORDER BY updated_at ASC, rowid ASC LIMIT ?)`)
          .run(userId, count - MAX_SUBSCRIPTIONS + 1);
      }
    }

    const now = Date.now();

    sql(`INSERT INTO push_subscriptions
      (endpoint, user_id, p256dh, auth, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        updated_at = excluded.updated_at
      WHERE push_subscriptions.user_id = excluded.user_id`)
      .run(endpoint, userId, p256dh, auth, now, now);

    return { subscribed: true };
  }

  function unsubscribe(userId, data) {
    const endpoint = data?.endpoint;

    if (!validEndpoint(endpoint)) {
      throw new Error("Некорректный адрес Push-подписки.");
    }

    const result = sql(
      "DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?"
    ).run(endpoint, userId);

    return { unsubscribed: result.changes > 0 };
  }

  function subscribeFcm(userId, data) {
    const token = data?.token;
    const platform = data?.platform === "ios" ? "ios" : "android";
    const silent = data?.silent === true ? 1 : 0;
    if (typeof token !== "string" || token.length < 20 || token.length > 4096 ||
        /\s|[\u0000-\u001f]/.test(token)) {
      throw new Error("Некорректный FCM-токен.");
    }

    const existing = sql("SELECT user_id FROM fcm_tokens WHERE token = ?").get(token);
    if (!existing) {
      const count = sql("SELECT COUNT(*) AS n FROM fcm_tokens WHERE user_id = ?").get(userId).n;
      if (count >= MAX_SUBSCRIPTIONS) {
        sql(`DELETE FROM fcm_tokens WHERE token IN (
          SELECT token FROM fcm_tokens WHERE user_id = ?
          ORDER BY updated_at ASC, rowid ASC LIMIT ?)`)
          .run(userId, count - MAX_SUBSCRIPTIONS + 1);
      }
    }

    const now = Date.now();
    sql(`INSERT INTO fcm_tokens (token, user_id, platform, silent, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(token) DO UPDATE SET
        user_id = excluded.user_id,
        platform = excluded.platform,
        silent = excluded.silent,
        updated_at = excluded.updated_at`)
      .run(token, userId, platform, silent, now, now);
    return { subscribed: true };
  }

  function unsubscribeFcm(userId, data) {
    const token = data?.token;
    if (typeof token !== "string" || token.length < 20 || token.length > 4096) {
      throw new Error("Некорректный FCM-токен.");
    }
    const result = sql("DELETE FROM fcm_tokens WHERE token = ? AND user_id = ?").run(token, userId);
    return { unsubscribed: result.changes > 0 };
  }

  // payload — объект или функция (userId) => объект | null (null: этому получателю не отправлять)
  const SEND_OPTIONS = { TTL: 24 * 60 * 60, urgency: "high", timeout: 15000 };

  function notify(userIds, payload) {
    if ((!enabled || typeof sender !== "function") && (!fcmEnabled || typeof fcmSender !== "function")) return;

    const recipients = [...new Set(userIds)];

    queueMicrotask(() => {
      for (const userId of recipients) {
        let subscriptions = [], tokens = [];
        try {
          if (enabled && typeof sender === "function") {
            subscriptions = sql(
              "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?"
            ).all(userId);
          }
          if (fcmEnabled && typeof fcmSender === "function") {
            tokens = sql("SELECT token, silent FROM fcm_tokens WHERE user_id = ?").all(userId);
          }
        } catch {
          console.warn("Push: не удалось получить список подписок пользователя.");
          continue;
        }

        let body;
        try { body = typeof payload === "function" ? payload(userId) : payload; } catch { continue; }
        if (!body) continue;

        for (const item of subscriptions) {
          const subscription = {
            endpoint: item.endpoint,
            keys: { p256dh: item.p256dh, auth: item.auth }
          };

          Promise.resolve()
            .then(() => sender(subscription, JSON.stringify(body), SEND_OPTIONS))
            .catch(error => {
              const status = Number(error?.statusCode);
              if (status === 404 || status === 410) {
                try {
                  sql("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
                    .run(item.endpoint, userId);
                } catch {
                  console.warn("Web Push: не удалось удалить устаревшую подписку.");
                }
              } else {
                console.warn("Web Push: не удалось отправить уведомление.");
              }
            });
        }

        for (const item of tokens) {
          const title = String(body.senderName || body.chatName || "AXML").slice(0, 80);
          const notificationBody = String(body.text || "Новое сообщение").slice(0, 160);
          const data = {};
          for (const key of ["chatId", "messageId", "senderName", "chatName", "text"]) {
            if (body[key] !== undefined && body[key] !== null) data[key] = String(body[key]).slice(0, 2000);
          }
          Promise.resolve()
            .then(() => fcmSender(item.token, {
              notification: { title, body: notificationBody },
              data,
              silent: !!item.silent
            }))
            .catch(error => {
              const code = String(error?.code || "");
              if (code === "messaging/registration-token-not-registered" ||
                  code === "messaging/invalid-registration-token") {
                try {
                  sql("DELETE FROM fcm_tokens WHERE token = ? AND user_id = ?").run(item.token, userId);
                } catch {
                  console.warn("FCM: не удалось удалить устаревший токен.");
                }
              } else {
                console.warn("FCM: не удалось отправить уведомление.");
              }
            });
        }
      }
    });
  }

  return {
    enabled,
    publicKey: enabled ? publicKey : null,
    subscribe,
    unsubscribe,
    subscribeFcm,
    unsubscribeFcm,
    fcmEnabled,
    notify
  };
}

module.exports = { createPushService, validEndpoint, validKey };
