const webPush = require("web-push");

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
  sendPush = null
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

  // payload — объект или функция (userId) => объект | null (null: этому получателю не отправлять)
  const SEND_OPTIONS = { TTL: 24 * 60 * 60, urgency: "high", timeout: 15000 };

  function notify(userIds, payload) {
    if (!enabled || typeof sender !== "function") return;

    const recipients = [...new Set(userIds)];

    queueMicrotask(() => {
      for (const userId of recipients) {
        let subscriptions;

        try {
          subscriptions = sql(
            "SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = ?"
          ).all(userId);
        } catch {
          console.warn("Web Push: не удалось получить подписки пользователя.");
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
                  sql(
                    "DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?"
                  ).run(item.endpoint, userId);
                } catch {
                  console.warn("Web Push: не удалось удалить устаревшую подписку.");
                }
              } else {
                console.warn("Web Push: не удалось отправить уведомление.");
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
    notify
  };
}

module.exports = { createPushService, validEndpoint, validKey };
