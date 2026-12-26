// Сервер AVORERXM: всё общение идёт по WebSocket (/ws).
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const {
  openDb, ensureSystemChats, ensureUserSystemChats,
  hashPassword, checkPassword, cleanLogin, validPassword, LOGIN_RE, PASSWORD_MIN
} = require("./db");
const { sendEmail: sendEmailViaResend } = require("./email");
const { createPushService } = require("./push");
const { createNotifySettings, previewOf } = require("./notify-settings");
const { createMediaHandler } = require("./media");
const { createMessageMediaHandler, backfillImageSizes } = require("./message-media");
const { createAiBridgeHandler } = require("./ai-bridge");
const { createStickerStore, StickerError } = require("./stickers");
const { createTelegramStickers } = require("./telegram-stickers");

const SESSION_MS = 30 * 24 * 3600 * 1000;
const SESSION_REFRESH_MS = 24 * 3600 * 1000; // сеанс продлевается при использовании, но не чаще раза в сутки
const PAGE = 50;
const TEXT_MAX = 2000;
const TEXT_TOTAL_MAX = 100000;
const FORWARD_MAX = 50;
// частей за 5 секунд: хватает на один текст максимальной длины (не больше 72 частей)
const SEND_PARTS_MAX = 75;
const ANON_PAYLOAD_MAX = 16 * 1024;
const RESERVED_GROUP_NAMES = new Set(["информационный канал", "инфо канал", "избранные", "избранное"]);
const FAIL_WINDOW = 5 * 60 * 1000;
const WEB = path.join(__dirname, "..", "docs");
const TYPES = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript", ".wav": "audio/wav", ".txt": "text/plain; charset=utf-8" };

class Fail extends Error { // ошибка, которую можно показать пользователю
  constructor(message, code) { super(message); this.code = code || "error"; }
}

function loadConfig() {
  const file = path.join(__dirname, "config.json");
  const fallback = path.join(__dirname, "config.example.json");
  return JSON.parse(fs.readFileSync(fs.existsSync(file) ? file : fallback, "utf8"));
}

function createServer({ db = openDb(), allowedOrigins = [], sendEmail = sendEmailViaResend, emailCodeSecret = process.env.EMAIL_CODE_SECRET || "", pushOptions = {}, mediaDir = process.env.XM_MEDIA_DIR || "", telegramOptions = {} } = {}) {
  ensureSystemChats(db);
  const sql = text => db.prepare(text);
  const pushService = createPushService(db, pushOptions);
  const notifySettings = createNotifySettings(db);
  const sha = value => crypto.createHash("sha256").update(value).digest("hex");
  const dummyHash = hashPassword(crypto.randomBytes(16).toString("hex")); // чтобы по времени ответа нельзя было угадать логин
  const fails = new Map();

  /* ---------- защита от подбора пароля ---------- */
  function recent(key) {
    const list = (fails.get(key) || []).filter(t => Date.now() - t < FAIL_WINDOW);
    if (list.length) fails.set(key, list); else fails.delete(key);
    return list;
  }
  // попытку записываем до проверки пароля, иначе пачка параллельных запросов проскочит лимит
  function attempt(ws, login) {
    const keys = [["ip " + ws.ip, 20], ["pair " + ws.ip + " " + login, 5]];
    if (keys.some(([key, max]) => recent(key).length >= max)) throw new Fail("Слишком много попыток. Подожди 5 минут.");
    const stamp = Date.now();
    keys.forEach(([key]) => fails.set(key, [...recent(key), stamp]));
    return () => keys.forEach(([key]) => { // пароль верный: эту попытку не считаем
      const list = recent(key), i = list.indexOf(stamp);
      if (i >= 0) list.splice(i, 1);
    });
  }

  /* ---------- подтверждение email ---------- */
  const EMAIL_CODE_TTL = 10 * 60 * 1000;
  const EMAIL_CODE_COOLDOWN = 60 * 1000;
  const EMAIL_CODE_MAX_ATTEMPTS = 5;
  const EMAIL_CODE_SECRET = emailCodeSecret;
  const emailIpSends = new Map();

  function normalizeEmail(value) {
    return typeof value === "string" ? value.trim().toLowerCase() : "";
  }

  function validEmail(value) {
    if (typeof value !== "string" || value.length > 254) return false;

    const parts = value.split("@");
    if (parts.length !== 2) return false;

    const [local, domain] = parts;
    if (!local || local.length > 64 || local.startsWith(".") ||
        local.endsWith(".") || local.includes("..")) return false;

    const allowed = "abcdefghijklmnopqrstuvwxyz0123456789.!#$%&'*+/=?^_`{|}~-";
    if ([...local].some(char => !allowed.includes(char))) return false;

    const labels = domain.split(".");
    if (labels.length < 2) return false;

    return labels.every(label => {
      if (label.length < 1 || label.length > 63 ||
          label.startsWith("-") || label.endsWith("-")) return false;
      return [...label].every(char =>
        "abcdefghijklmnopqrstuvwxyz0123456789-".includes(char)
      );
    });
  }

  function emailCodeHash(challengeId, code) {
    if (!EMAIL_CODE_SECRET) throw new Fail("Почтовое подтверждение временно недоступно.", "email_unavailable");
    return crypto.createHmac("sha256", EMAIL_CODE_SECRET)
      .update(challengeId + ":" + code)
      .digest("hex");
  }

  let lastEmailIpCleanup = 0;

  function checkEmailIpLimit(ip) {
    const now = Date.now();
    const key = String(ip || "unknown");

    if (now - lastEmailIpCleanup >= 60 * 1000) {
      for (const [savedIp, times] of emailIpSends) {
        const recentTimes = times.filter(time => now - time < 60 * 60 * 1000);
        if (recentTimes.length) emailIpSends.set(savedIp, recentTimes);
        else emailIpSends.delete(savedIp);
      }
      lastEmailIpCleanup = now;
    }

    const recent = (emailIpSends.get(key) || []).filter(time => now - time < 60 * 60 * 1000);
    if (recent.length >= 10) throw new Fail("Слишком много запросов. Попробуй позже.", "rate_limit");
    if (!emailIpSends.has(key) && emailIpSends.size >= 10000) {
      throw new Fail("Слишком много запросов. Попробуй позже.", "rate_limit");
    }

    recent.push(now);
    emailIpSends.set(key, recent);
  }

  async function createEmailChallenge({
    ws, purpose, email, userId = null, payload = null, background = false
  }) {
    const now = Date.now();
    const previous = sql(
      "SELECT created_at, resend_after FROM email_challenges WHERE email = ? AND purpose = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1"
    ).get(email, purpose);

    if (previous && previous.resend_after > now) {
      throw new Fail("Повторно запросить код можно через минуту.", "cooldown");
    }

    const recentCount = sql(
      "SELECT COUNT(*) AS n FROM email_challenges WHERE email = ? AND purpose = ? AND created_at > ?"
    ).get(email, purpose, now - 60 * 60 * 1000).n;

    if (recentCount >= 5) throw new Fail("Для этого адреса слишком много запросов. Попробуй позже.", "rate_limit");
    checkEmailIpLimit(ws.ip);

    const challengeId = crypto.randomBytes(24).toString("hex");
    const code = String(crypto.randomInt(100000, 1000000));
    const expiresAt = now + EMAIL_CODE_TTL;

    sql(`INSERT INTO email_challenges
      (id, user_id, purpose, email, code_hash, payload, attempts, send_count,
       created_at, expires_at, resend_after, last_sent_at)
      VALUES (?, ?, ?, ?, ?, ?, 0, 1, ?, ?, ?, ?)`)
      .run(
        challengeId, userId, purpose, email, emailCodeHash(challengeId, code),
        payload ? JSON.stringify(payload) : null,
        now, expiresAt, now + EMAIL_CODE_COOLDOWN, now
      );

    const delivery = () => sendEmail({
      to: email,
      subject: "Код подтверждения AVORERXML",
      text: `Твой код подтверждения: ${code}\n\nКод действует 10 минут. Если ты не запрашивал его, просто проигнорируй это письмо.`,
      html: `<p>Твой код подтверждения AVORERXML:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>Код действует 10 минут. Если ты не запрашивал его, просто проигнорируй это письмо.</p>`
    });

    const invalidatePrevious = () => {
      sql("UPDATE email_challenges SET used_at = ? WHERE email = ? AND purpose = ? AND id != ? AND used_at IS NULL")
        .run(Date.now(), email, purpose, challengeId);
    };

    if (background) {
      Promise.resolve()
        .then(delivery)
        .then(invalidatePrevious)
        .catch(() => {
          sql("DELETE FROM email_challenges WHERE id = ?").run(challengeId);
        });
    } else {
      try {
        await delivery();
      } catch (error) {
        sql("DELETE FROM email_challenges WHERE id = ?").run(challengeId);
        throw new Fail("Не удалось отправить письмо. Проверь адрес и попробуй позже.", "email_send_failed");
      }
      invalidatePrevious();
    }

    return {
      challengeId,
      expiresIn: EMAIL_CODE_TTL / 1000,
      resendAfter: EMAIL_CODE_COOLDOWN / 1000
    };
  }

  function verifyEmailChallenge(challengeId, purpose, code, { consume = true } = {}) {
    if (typeof challengeId !== "string" || challengeId.length > 100 ||
        typeof code !== "string" || !/^\d{6}$/.test(code)) {
      throw new Fail("Неверный или просроченный код.", "invalid_code");
    }

    const challenge = sql(
      "SELECT * FROM email_challenges WHERE id = ? AND purpose = ? AND used_at IS NULL"
    ).get(challengeId, purpose);

    if (!challenge || challenge.expires_at <= Date.now() ||
        challenge.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
      throw new Fail("Неверный или просроченный код.", "invalid_code");
    }

    const actual = Buffer.from(emailCodeHash(challengeId, code), "hex");
    const expected = Buffer.from(challenge.code_hash, "hex");
    const matches = actual.length === expected.length &&
      crypto.timingSafeEqual(actual, expected);

    if (!matches) {
      sql("UPDATE email_challenges SET attempts = attempts + 1 WHERE id = ?").run(challengeId);
      throw new Fail("Неверный или просроченный код.", "invalid_code");
    }

    if (consume) {
      sql("UPDATE email_challenges SET used_at = ? WHERE id = ?").run(Date.now(), challengeId);
    }
    return challenge;
  }

  async function startPasswordReset(ws, email) {
    const user = sql(
      "SELECT id FROM users WHERE lower(email) = ? AND email_verified_at IS NOT NULL"
    ).get(email);

    if (user) {
      return await createEmailChallenge({
        ws,
        purpose: "password_reset",
        email,
        userId: user.id,
        background: true
      });
    }

    // Для неизвестного адреса создаём фиктивную заявку той же формы,
    // но без отправки письма и без возможности подтвердить её кодом.
    const now = Date.now();
    const previous = sql(
      "SELECT resend_after FROM email_challenges WHERE email = ? AND purpose = ? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1"
    ).get(email, "password_reset");

    if (previous && previous.resend_after > now) {
      throw new Fail("Повторно запросить код можно через минуту.", "cooldown");
    }

    const recentCount = sql(
      "SELECT COUNT(*) AS n FROM email_challenges WHERE email = ? AND purpose = ? AND created_at > ?"
    ).get(email, "password_reset", now - 60 * 60 * 1000).n;

    if (recentCount >= 5) {
      throw new Fail("Для этого адреса слишком много запросов. Попробуй позже.", "rate_limit");
    }

    checkEmailIpLimit(ws.ip);

    const challengeId = crypto.randomBytes(24).toString("hex");
    sql(`INSERT INTO email_challenges
      (id, user_id, purpose, email, code_hash, payload, attempts, send_count,
       created_at, expires_at, resend_after, last_sent_at)
      VALUES (?, NULL, 'password_reset', ?, ?, NULL, 0, 1, ?, ?, ?, ?)`)
      .run(
        challengeId, email, crypto.randomBytes(32).toString("hex"),
        now, now + EMAIL_CODE_TTL, now + EMAIL_CODE_COOLDOWN, now
      );

    sql("UPDATE email_challenges SET used_at = ? WHERE email = ? AND purpose = ? AND id != ? AND used_at IS NULL")
      .run(now, email, "password_reset", challengeId);

    return {
      challengeId,
      expiresIn: EMAIL_CODE_TTL / 1000,
      resendAfter: EMAIL_CODE_COOLDOWN / 1000
    };
  }

  /* ---------- HTTP: аватарки, проверка живости и локальный просмотр сайта ---------- */
  const mediaHandler = createMediaHandler({
    db, mediaDir, allowedOrigins,
    isInviteValid(token, chatId) {
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
      const invite = sql("SELECT * FROM group_invites WHERE token_hash = ? AND chat_id = ?").get(sha(token), chatId);
      if (!invite) return false;
      try { checkInviteActive(invite); return true; } catch (error) { return false; }
    },
    onGroupAvatarChanged(chatId) {
      const row = sql("SELECT id, name FROM chats WHERE id = ?").get(chatId);
      if (!row) return;
      for (const userId of memberIds(chatId)) sendToUsers([userId], {
        type: "group_updated", chatId,
        chat: groupSummary({ ...row, type: "group" }, { id: userId })
      });
    },
    resolveSession(token) {
      if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
      return sql(`SELECT u.id, u.login FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`).get(sha(token), Date.now()) || null;
    }
  });
  function resolveMediaSession(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
    return sql("SELECT u.id, u.login FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").get(sha(token), Date.now()) || null;
  }
  const messageMediaHandler = createMessageMediaHandler({ db, mediaDir, allowedOrigins, resolveSession: resolveMediaSession });
  const stickers = createStickerStore({ db, mediaDir, allowedOrigins, resolveSession: resolveMediaSession });
  const telegram = createTelegramStickers(stickers, mediaDir ? telegramOptions : { token: "" });
  if (mediaDir) setImmediate(() => backfillImageSizes({ db, mediaDir }).catch(() => {}));   // размеры старых фото (JPEG/WebP) — в базу, чтобы клиенту не приходилось качать начало файла
  let aiBridgeHandler = null;
  const server = http.createServer(async (req, res) => {
    let parsed;
    try { parsed = new URL(req.url, "http://x"); } catch (e) { res.writeHead(400).end(); return; }
    try {
      if (await mediaHandler(req, res, parsed)) return;
      if (await messageMediaHandler(req, res, parsed)) return;
      if (await stickers.handleMedia(req, res, parsed)) return;
      if (aiBridgeHandler && await aiBridgeHandler(req, res, parsed)) return;
    } catch (error) {
      console.error("Ошибка HTTP-медиа:", error);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify({ ok: false, error: "Ошибка на сервере." }));
      else res.destroy();
      return;
    }
    let name;
    try { name = decodeURIComponent(parsed.pathname); } catch (e) { res.writeHead(400).end(); return; }
    if (name === "/health") { res.writeHead(200, { "Content-Type": "text/plain" }).end("ok"); return; }
    const file = path.join(WEB, name === "/" ? "index.html" : name);
    if (!file.startsWith(WEB + path.sep)) { res.writeHead(404).end(); return; }
    fs.readFile(file, (error, data) => {
      if (error) { res.writeHead(404).end("not found"); return; }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "X-Content-Type-Options": "nosniff" }).end(data);
    });
  });
  server.once("listening", () => telegram.start());

  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });

  const isLocal = value => /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(value);
  server.on("upgrade", (req, socket, head) => {
    const origin = req.headers.origin || "";
    // localhost пускаем только при прямом подключении, не через туннель
    const direct = !req.headers["cf-connecting-ip"];
    const ok = req.url === "/ws" && (allowedOrigins.includes(origin) || (direct && isLocal(origin)));
    if (!ok) { socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    wss.handleUpgrade(req, socket, head, ws => {
      // сервер слушает только 127.0.0.1, поэтому этот заголовок приходит от cloudflared
      ws.ip = String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress);
      ws.origin = origin;
      wss.emit("connection", ws);
    });
  });

  const push = (ws, data) => { if (ws.readyState === 1) ws.send(JSON.stringify(data)); };

  // действующий пользователь соединения (сеанс могли отозвать, в том числе через admin.js)
  function sessionUser(ws) {
    if (!ws.session) return null;
    return sql(`SELECT u.id, u.login, u.password, u.created_at FROM sessions s JOIN users u ON u.id = s.user_id
                WHERE s.token_hash = ? AND s.expires_at > ?`).get(ws.session, Date.now()) || null;
  }

  function sendToUsers(ids, data, except) {
    const set = new Set(ids);
    for (const ws of wss.clients) {
      if (ws === except) continue;
      const user = sessionUser(ws);
      if (user && set.has(user.id)) push(ws, data);
    }
  }

  // Кто сейчас смотрит этот чат (вкладка открыта, видима и в фокусе), тому системный пуш не нужен:
  // сообщение и так пришло по WebSocket. Отметку клиент обновляет раз в минуту, чтобы уснувшее устройство не глушило пуши.
  const VIEWING_TTL_MS = 90 * 1000;
  function viewingUserIds(chatId) {
    const out = new Set(), now = Date.now();
    for (const ws of wss.clients) {
      if (ws.viewingChat === chatId && now - ws.viewingAt < VIEWING_TTL_MS && ws.userId) out.add(ws.userId);
    }
    return out;
  }
  // Пуш о новом сообщении: не тому, кто смотрит чат, и только если получатель не отключил этот чат или категорию.
  // Имя и текст попадают в пуш, лишь когда получатель включил их в настройках (по умолчанию — только имя, без текста).
  function notifyUnlessViewing(userIds, payload, context = {}) {
    const viewing = viewingUserIds(Number(payload.chatId));
    const rest = viewing.size ? userIds.filter(id => !viewing.has(id)) : userIds;
    if (!rest.length) return;
    pushService.notify(rest, userId => {
      const settings = notifySettings.allow(userId, Number(payload.chatId), context.chatType);
      if (!settings) return null;
      const body = { ...payload, senderName: settings.showName ? payload.senderName : "" };
      if (settings.showName && context.chatName) body.chatName = String(context.chatName).slice(0, 80);
      if (settings.showText && context.preview) body.text = context.preview;
      return body;
    });
  }

  const onlineIds = () => new Set([...wss.clients].map(ws => sessionUser(ws)?.id).filter(Boolean));

  function broadcastPresence(userId, online) {
    const user = sql("SELECT login, last_seen FROM users WHERE id = ?").get(userId);
    if (!user) return;
    const event = {
      type: "presence",
      login: user.login,
      online,
      lastSeen: user.last_seen ?? null
    };
    for (const client of wss.clients) {
      if (sessionUser(client)) push(client, event);
    }
  }

  function markOfflineIfLast(userId, except = null) {
    if (!userId) return;
    for (const client of wss.clients) {
      if (client === except) continue;
      if (sessionUser(client)?.id === userId) return;
    }
    const lastSeen = Date.now();
    const result = sql("UPDATE users SET last_seen = ? WHERE id = ?").run(lastSeen, userId);
    if (result.changes) broadcastPresence(userId, false);
  }

  const memberIds = chatId => sql("SELECT user_id FROM members WHERE chat_id = ?").all(chatId).map(r => r.user_id);

  // Скользящий срок сеанса: пока человек пользуется мессенджером, его не выкидывает ровно через 30 дней после входа.
  function touchSession(tokenHash) {
    if (!tokenHash) return;
    const now = Date.now();
    sql("UPDATE sessions SET expires_at = ? WHERE token_hash = ? AND expires_at > ? AND expires_at < ?")
      .run(now + SESSION_MS, tokenHash, now, now + SESSION_MS - SESSION_REFRESH_MS);
  }

  function openSession(ws, userId) {
    const wasOnline = onlineIds().has(userId);
    const token = crypto.randomBytes(32).toString("base64url");
    sql("DELETE FROM sessions WHERE expires_at <= ?").run(Date.now());
    const tokenHash = sha(token);
    sql("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)").run(tokenHash, userId, Date.now() + SESSION_MS);
    ws.session = tokenHash;
    ws.userId = userId;
    if (!wasOnline) broadcastPresence(userId, true);
    return token;
  }

  /* ---------- чаты ---------- */
  function findUser(login) {
    const user = sql("SELECT id, login FROM users WHERE login = ?").get(cleanLogin(login));
    if (!user) throw new Fail("Пользователь не найден: " + cleanLogin(login).slice(0, 24));
    return user;
  }

  function myChat(me, chatId) {
    const chat = sql(`SELECT c.id, c.type, c.name,
        sc.kind AS systemKind, sc.owner_id AS systemOwnerId
      FROM chats c
      JOIN members m ON m.chat_id = c.id
      LEFT JOIN system_chats sc ON sc.chat_id = c.id
      WHERE c.id = ? AND m.user_id = ?`).get(Number(chatId) || 0, me.id);
    if (!chat || (chat.systemKind === "favorites" && chat.systemOwnerId !== me.id)) {
      throw new Fail("Чат недоступен.", "no_chat");
    }
    return chat;
  }

  function groupRole(chatId, userId) {
    return sql("SELECT role FROM group_roles WHERE chat_id = ? AND user_id = ?").get(chatId, userId)?.role || "member";
  }
  function requireGroupAdmin(chat, me) {
    const role = groupRole(chat.id, me.id);
    if (role !== "owner" && role !== "admin") throw new Fail("Недостаточно прав для управления группой.", "forbidden");
    return role;
  }
  function requireGroupManager(chat, me) {
    const role = groupRole(chat.id, me.id);
    if (!["owner", "admin", "moderator"].includes(role)) throw new Fail("Недостаточно прав для этого действия.", "forbidden");
    return role;
  }
  // приглашать (ссылки и добавление по нику) могут владелец, администраторы и модераторы, а обычные участники — если это включено в настройках
  function requireGroupInviter(chat, me) {
    const role = groupRole(chat.id, me.id);
    if (["owner", "admin", "moderator"].includes(role)) return role;
    if (sql("SELECT members_can_invite FROM group_settings WHERE chat_id = ?").get(chat.id)?.members_can_invite) return role;
    throw new Fail("Приглашать в эту группу могут только владелец, администраторы и модераторы.", "forbidden");
  }
  function requireCanSend(chat, me) {
    if (chat.type !== "group" || chat.systemKind) return;
    const settings = sql("SELECT admins_only FROM group_settings WHERE chat_id = ?").get(chat.id);
    if (settings?.admins_only && !["owner", "admin", "moderator"].includes(groupRole(chat.id, me.id))) {
      throw new Fail("В этой группе писать могут только администраторы и модераторы.", "admins_only");
    }
  }
  function groupSummary(chat, me) {
    const role = groupRole(chat.id, me.id);
    const settings = sql("SELECT admins_only, members_can_invite FROM group_settings WHERE chat_id = ?").get(chat.id);
    const avatar = sql("SELECT media_id FROM group_avatars WHERE chat_id = ?").get(chat.id);
    return { id: chat.id, type: "group", name: chat.name, role,
      adminsOnly: !!settings?.admins_only,
      membersCanInvite: !!settings?.members_can_invite,
      avatarUrl: avatar ? "/media/group-avatar/" + chat.id + "?v=" + avatar.media_id : null };
  }
  function notifyGroupUpdated(chatId) {
    const row = sql("SELECT id, name FROM chats WHERE id = ?").get(chatId);
    if (!row) return;
    for (const userId of memberIds(chatId)) sendToUsers([userId], {
      type: "group_updated", chatId,
      chat: groupSummary({ ...row, type: "group" }, { id: userId })
    });
  }
  function myGroup(me, chatId) {
    const chat = myChat(me, chatId);
    if (chat.type !== "group" || chat.systemKind) throw new Fail("Это не группа.");
    return { ...chat, role: groupRole(chat.id, me.id) };
  }

  function notifyState(me) {
    const exceptions = [];
    for (const item of notifySettings.exceptions(me.id)) {
      const chat = sql("SELECT id, type, name FROM chats WHERE id = ?").get(item.chatId);
      if (!chat) continue;
      const info = describe(me, chat);
      exceptions.push({ chatId: chat.id, type: chat.type, name: info.name, avatarUrl: info.avatarUrl || null, mode: item.mode });
    }
    return { settings: notifySettings.get(me.id), exceptions };
  }

  function describe(me, chat) {
    if (chat.systemKind === "info") {
      return {
        id: chat.id, type: "info", name: "Информационный канал",
        canSend: false, canForwardTo: false, notificationsEnabled: false
      };
    }
    if (chat.systemKind === "favorites") {
      return {
        id: chat.id, type: "favorites", name: "Избранные",
        canSend: true, canForwardTo: true, notificationsEnabled: true
      };
    }
    if (chat.type === "group") return groupSummary(chat, me);
    const peer = sql("SELECT u.login, u.account_type AS accountType FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.user_id != ?").get(chat.id, me.id);
    const isAiChat = peer?.accountType === "ai";
    return { id: chat.id, type: "dm", name: isAiChat ? "ИИ Асистент" : peer ? peer.login : "удалён", ...(isAiChat ? { login: peer.login, isAiChat: true, aiOnline: !!(aiBridgeHandler && aiBridgeHandler.isOnline()) } : {}) };
  }

  const MESSAGE = `SELECT m.id, m.chat_id AS chatId, m.sender_id AS senderId,
                   m.text, m.created_at AS time, u.login AS "from",
                   m.forwarded_from_login AS forwardedFromLogin,
                   m.forwarded_from_chat_name AS forwardedFromChatName,
                   m.reply_to_id AS replyToId
                   FROM messages m LEFT JOIN users u ON u.id = m.sender_id`;

  function cleanupUnusedMessageMedia(rows) {
    if (!mediaDir || !rows || !rows.length) return;
    const root = path.resolve(mediaDir) + path.sep;
    for (const row of rows) {
      if (sql("SELECT 1 FROM message_attachments WHERE media_id = ?").get(row.id) ||
          sql("SELECT 1 FROM user_avatars WHERE media_id = ?").get(row.id)) continue;
      const removed = sql("DELETE FROM media_files WHERE id = ?").run(row.id);
      if (!removed.changes) continue;
      const file = path.resolve(mediaDir, row.storage_key);
      if (file.startsWith(root)) {
        try { fs.unlinkSync(file); } catch (error) {
          if (error.code !== "ENOENT") console.error("Не удалось удалить медиафайл:", error);
        }
      }
    }
  }

  function messageMediaRows(messageId) {
    return sql("SELECT f.id, f.storage_key FROM message_attachments a JOIN media_files f ON f.id = a.media_id WHERE a.message_id = ?").all(messageId);
  }

  function chatMediaRows(chatId) {
    return sql("SELECT DISTINCT f.id, f.storage_key FROM message_attachments a JOIN messages m ON m.id = a.message_id JOIN media_files f ON f.id = a.media_id WHERE m.chat_id = ?").all(chatId);
  }

  // Краткая цитата исходного сообщения для ответа: автор, начало текста и тип вложения; удалённое исходное сообщение помечается deleted
  function replyPreview(chatId, id) {
    const row = sql(MESSAGE + " WHERE m.id = ? AND m.chat_id = ?").get(id, chatId);
    if (!row) return { id, deleted: true };
    const media = sql("SELECT f.media_type AS mediaType, f.original_name AS name FROM message_attachments a JOIN media_files f ON f.id = a.media_id WHERE a.message_id = ? ORDER BY a.position LIMIT 1").get(id);
    // голосовое сообщение — файл voice_<секунды>.<расширение>; в ответе на него клиент пишет «Голосовое сообщение»
    if (media && media.mediaType === "file" && /^voice_\d+\.[a-z0-9]+$/i.test(String(media.name || ""))) media.mediaType = "voice";
    const chars = Array.from(row.text || "");
    return {
      id, from: row.from || "", text: chars.slice(0, 140).join("") + (chars.length > 140 ? "…" : ""),
      ...(media ? { mediaType: media.mediaType } : stickers.forMessage(id) ? { mediaType: "sticker" } : {})
    };
  }

  // Набор реакций; тот же список, что в js/app.js на клиенте (только смайлы Unicode 8 и старше — работают на iOS 9)
  const REACTION_EMOJI = new Set(["❤️", "👍", "👎", "🔥", "😁", "😢", "🎉", "😱", "😍", "🤔", "👏", "🙏", "👌", "😘", "😎", "😡",
    "🤗", "💯", "💔", "🤝", "👀", "😭", "😇", "😴", "🙈", "🙉", "🙊", "🤓", "🍓", "🍌", "🏆", "⚡", "🐳", "🦄", "💩", "👻",
    "🎃", "🎄", "☃", "💋", "😈", "🌚", "🌭", "🍾", "🕊", "😂", "🙄", "😐"]);
  // реакции сообщения: по смайлам, самые популярные первыми; users — кто и когда поставил
  function reactionsOf(messageId) {
    const rows = sql(`SELECT r.emoji, u.login, r.created_at AS at
      FROM message_reactions r JOIN users u ON u.id = r.user_id
      WHERE r.message_id = ? ORDER BY r.created_at, r.rowid`).all(messageId);
    const byEmoji = new Map();
    for (const row of rows) {
      if (!byEmoji.has(row.emoji)) byEmoji.set(row.emoji, { emoji: row.emoji, users: [] });
      byEmoji.get(row.emoji).users.push({ login: row.login, at: row.at });
    }
    return [...byEmoji.values()].sort((a, b) => b.users.length - a.users.length || a.users[0].at - b.users[0].at);
  }

  function withReadReceipts(message) {
    if (!message) return message;

    const readRows = sql(`SELECT u.login,
        (SELECT MIN(e.at) FROM read_events e WHERE e.chat_id = m.chat_id AND e.user_id = m.user_id AND e.up_to_id >= ?) AS readAt
      FROM members m
      JOIN users u ON u.id = m.user_id
      JOIN chat_reads cr ON cr.chat_id = m.chat_id AND cr.user_id = m.user_id
      WHERE m.chat_id = ? AND (? IS NULL OR m.user_id != ?)
        AND cr.last_read_message_id >= ?
      ORDER BY u.login`).all(
        message.id, message.chatId, message.senderId, message.senderId, message.id
      );
    const readers = readRows.map(row => row.login);
    const readTimes = {};
    for (const row of readRows) if (row.readAt) readTimes[row.login] = row.readAt; // у старых прочтений времени нет

    const total = sql(`SELECT COUNT(*) AS count FROM members
      WHERE chat_id = ? AND (? IS NULL OR user_id != ?)`)
      .get(message.chatId, message.senderId, message.senderId).count;

    const { forwardedFromLogin, forwardedFromChatName, replyToId, ...publicMessage } = message;
    const sticker = stickers.forMessage(message.id);
    return {
      ...publicMessage,
      ...(replyToId ? { replyTo: replyPreview(message.chatId, replyToId) } : {}),
      ...(() => { const reactions = reactionsOf(message.id); return reactions.length ? { reactions } : {}; })(),
      ...(message.senderId && sql("SELECT 1 FROM chats WHERE id = ? AND type = 'group'").get(message.chatId)
        ? { senderRole: groupRole(message.chatId, message.senderId) } : {}),
      ...(forwardedFromLogin ? {
        forwardedFrom: {
          login: forwardedFromLogin,
          chatName: forwardedFromChatName || ""
        }
      } : {}),
      attachments: sql("SELECT f.id AS id, f.media_type AS mediaType, f.mime_type AS mimeType, f.size_bytes AS sizeBytes, f.original_name AS name, f.width AS width, f.height AS height, f.duration_ms AS durationMs FROM message_attachments a JOIN media_files f ON f.id=a.media_id WHERE a.message_id=? ORDER BY a.position").all(message.id).map(file => ({ ...file, url: "/media/file/" + file.id })),
      ...(sticker ? { sticker } : {}),
      ...(() => { const plays = voicePlaysOf(message.id); return plays.length ? { voiceListenedBy: plays } : {}; })(),
      readBy: { count: readers.length, total, readers, readTimes }
    };
  }

  // логины тех, кто уже прослушал голосовое сообщение (отправитель не считается)
  const VOICE_NAME = /^voice_\d+\.[a-z0-9]+$/i;
  function voicePlaysOf(messageId) {
    return sql("SELECT u.login AS login FROM voice_plays p JOIN users u ON u.id = p.user_id WHERE p.message_id = ? ORDER BY p.at").all(messageId).map(row => row.login);
  }

  aiBridgeHandler = createAiBridgeHandler({
    db,
    onReply({ chatId, messageId, botId, userId }) {
      const chat = sql("SELECT id, type, name FROM chats WHERE id = ?").get(chatId);
      const message = withReadReceipts(sql(MESSAGE + " WHERE m.id = ?").get(messageId));
      if (!chat || !message) return;
      for (const memberId of memberIds(chatId)) {
        sendToUsers([memberId], {
          type: "message",
          message,
          chat: describe({ id: memberId }, chat)
        });
      }
      notifyUnlessViewing([userId], {
        type: "message", chatId, senderName: "axmlai"
      }, { chatType: chat.type, chatName: "", preview: previewOf(message) });
    }
  });

  function history(chatId, before) {
    const rows = sql(MESSAGE + " WHERE m.chat_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ?")
      .all(chatId, Number(before) || Number.MAX_SAFE_INTEGER, PAGE + 1);
    return {
      more: rows.length > PAGE,
      messages: rows.slice(0, PAGE).reverse().map(withReadReceipts)
    };
  }

  function markRead(chatId, userId, messageId, except = null) {
    const last = messageId == null
      ? sql("SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_id = ?").get(chatId).id
      : Number(messageId);

    if (!Number.isSafeInteger(last) || last < 0) {
      throw new Fail("Некорректный ID сообщения.");
    }

    const exists = last === 0 || sql(
      "SELECT 1 FROM messages WHERE id = ? AND chat_id = ?"
    ).get(last, chatId);

    if (!exists) throw new Fail("Сообщение не найдено в этом чате.");

    const current = sql(
      "SELECT last_read_message_id FROM chat_reads WHERE chat_id = ? AND user_id = ?"
    ).get(chatId, userId)?.last_read_message_id ?? 0;

    const next = Math.max(current, last);

    sql(`INSERT INTO chat_reads (chat_id, user_id, last_read_message_id)
         VALUES (?, ?, ?)
         ON CONFLICT(chat_id, user_id) DO UPDATE SET
         last_read_message_id = MAX(chat_reads.last_read_message_id, excluded.last_read_message_id)`)
      .run(chatId, userId, next);

    if (next > current) {
      const at = Date.now();
      sql("INSERT INTO read_events (chat_id, user_id, up_to_id, at) VALUES (?, ?, ?, ?)").run(chatId, userId, next, at);
      const user = sql("SELECT login FROM users WHERE id = ?").get(userId);
      sendToUsers(memberIds(chatId), {
        type: "read",
        chatId,
        login: user.login,
        lastReadMessageId: next,
        at
      }, except);
    }

    return next;
  }

  function getInvite(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new Fail("Недействительная ссылка-приглашение.", "invite_invalid");
    const invite = sql(`SELECT i.*, c.name AS group_name, c.type AS group_type
      FROM group_invites i JOIN chats c ON c.id = i.chat_id
      WHERE i.token_hash = ?`).get(sha(token));
    if (!invite) throw new Fail("Ссылка-приглашение не найдена.", "invite_invalid");
    return invite;
  }

  function getProfile(token) {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token))
      throw new Fail("Недействительная ссылка профиля.", "profile_invalid");

    const profile = sql(`SELECT u.id, u.login
      FROM profile_links p
      JOIN users u ON u.id = p.user_id
      WHERE p.token = ?`).get(token);

    if (!profile) throw new Fail("Ссылка профиля не найдена.", "profile_invalid");
    return profile;
  }

  function checkInviteActive(invite) {
    if (invite.revoked_at) throw new Fail("Ссылка-приглашение отозвана.", "invite_revoked");
    if (invite.expires_at !== null && invite.expires_at <= Date.now())
      throw new Fail("Срок действия ссылки истёк.", "invite_expired");
    if (invite.max_uses !== null && invite.uses_count >= invite.max_uses)
      throw new Fail("Лимит использований ссылки исчерпан.", "invite_exhausted");
  }

  /* ---------- запросы вошедшего пользователя ---------- */
  const ACTIONS = {
    telegramStickerStatus(ws, me) {
      return { linked: stickers.linked(me.id), botUrl: telegram.url() };
    },
    telegramStickerAuthorize(ws, me, data) {
      return { confirmUrl: telegram.authorize(me.id, data.linkToken) };
    },
    telegramStickerRevoke(ws, me) {
      stickers.revoke(me.id);
      return { linked: false, botUrl: telegram.url() };
    },
    stickerLibrary(ws, me, data) {
      const after = data.after ?? 0;
      const setId = data.setId;
      if (!Number.isSafeInteger(after) || after < 0 ||
          (setId !== undefined && (!Number.isSafeInteger(setId) || setId < 1))) throw new Fail("Некорректная страница стикеров.");
      return setId === undefined ? stickers.listSets(me.id, after) : stickers.listItems(me.id, setId, after);
    },
    stickerSets(ws, me) {
      return stickers.manageSets(me.id);
    },
    stickerRecent(ws, me) {
      return stickers.recent(me.id);
    },
    stickerSetMove(ws, me, data) {
      if (!Number.isSafeInteger(data.setId) || data.setId < 1) throw new Fail("Набор не найден.");
      return stickers.moveSet(me.id, data.setId, data.direction);
    },
    stickerSetRemove(ws, me, data) {
      if (!Number.isSafeInteger(data.setId) || data.setId < 1) throw new Fail("Набор не найден.");
      return stickers.removeSet(me.id, data.setId);
    },
    stickerPack(ws, me, data) {
      if (!Number.isSafeInteger(data.stickerId) || data.stickerId < 1) throw new Fail("Стикер недоступен.", "sticker_not_found");
      return stickers.packFor(me.id, data.stickerId);
    },
    stickerSetAdd(ws, me, data) {
      if (!Number.isSafeInteger(data.setId) || data.setId < 1) throw new Fail("Набор не найден.");
      return stickers.addSet(me.id, data.setId);
    },
    stickerSingleAdd(ws, me, data) {
      if (!Number.isSafeInteger(data.stickerId) || data.stickerId < 1) throw new Fail("Стикер недоступен.", "sticker_not_found");
      return stickers.addSingle(me.id, data.stickerId);
    },
    stickerSingleRemove(ws, me, data) {
      if (!Number.isSafeInteger(data.stickerId) || data.stickerId < 1) throw new Fail("Стикер не найден.", "sticker_not_found");
      return stickers.removeSingle(me.id, data.stickerId);
    },
    pushConfig() {
      return {
        enabled: pushService.enabled,
        publicKey: pushService.publicKey
      };
    },

    // клиент сообщает, какой чат он сейчас показывает пользователю (chatId: null — никакой или окно не активно)
    viewChat(ws, me, data) {
      if (data.chatId === null || data.chatId === undefined) {
        ws.viewingChat = null; ws.viewingAt = 0;
        return { viewing: null };
      }
      const chat = myChat(me, data.chatId);
      if (!chat) throw new Fail("Чат не найден.");
      ws.viewingChat = chat.id; ws.viewingAt = Date.now();
      return { viewing: chat.id };
    },

    // реакция на сообщение: emoji — поставить или заменить свою, тот же смайл ещё раз или null — снять
    react(ws, me, data) {
      const chat = myChat(me, data.chatId);
      const messageId = data.messageId;
      if (!Number.isSafeInteger(messageId) || messageId < 1) throw new Fail("Некорректный ID сообщения.");
      if (!sql("SELECT 1 FROM messages WHERE id = ? AND chat_id = ?").get(messageId, chat.id)) throw new Fail("Сообщение не найдено.", "message_not_found");
      const emoji = data.emoji === undefined || data.emoji === null ? null : data.emoji;
      if (emoji !== null && !REACTION_EMOJI.has(emoji)) throw new Fail("Такой реакции нет.", "bad_reaction");
      const current = sql("SELECT emoji FROM message_reactions WHERE message_id = ? AND user_id = ?").get(messageId, me.id);
      if (emoji === null || (current && current.emoji === emoji)) {
        sql("DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?").run(messageId, me.id);
      } else {
        sql(`INSERT INTO message_reactions (message_id, user_id, emoji, created_at) VALUES (?, ?, ?, ?)
          ON CONFLICT(message_id, user_id) DO UPDATE SET emoji = excluded.emoji, created_at = excluded.created_at`)
          .run(messageId, me.id, emoji, Date.now());
      }
      const reactions = reactionsOf(messageId);
      sendToUsers(memberIds(chat.id), { type: "reactions", chatId: chat.id, messageId, reactions });
      return { reactions };
    },

    // человек прослушал голосовое сообщение: автору (и другим устройствам этого человека) уходит событие voicePlayed
    voicePlayed(ws, me, data) {
      const chat = myChat(me, data.chatId);
      const messageId = data.messageId;
      if (!Number.isSafeInteger(messageId) || messageId < 1) throw new Fail("Некорректный ID сообщения.");
      const message = sql("SELECT id, sender_id AS senderId FROM messages WHERE id = ? AND chat_id = ?").get(messageId, chat.id);
      if (!message) throw new Fail("Сообщение не найдено.", "message_not_found");
      const isVoice = sql("SELECT f.original_name AS name FROM message_attachments a JOIN media_files f ON f.id = a.media_id WHERE a.message_id = ?").all(messageId)
        .some(row => VOICE_NAME.test(row.name || ""));
      if (!isVoice) throw new Fail("Это не голосовое сообщение.", "not_voice");
      if (message.senderId === me.id) return { counted: false };   // свои сообщения автор может слушать сколько угодно, точка остаётся
      const added = sql("INSERT OR IGNORE INTO voice_plays (message_id, user_id, at) VALUES (?, ?, ?)").run(messageId, me.id, Date.now());
      if (added.changes) sendToUsers(memberIds(chat.id), { type: "voicePlayed", chatId: chat.id, messageId, login: me.login });
      return { counted: !!added.changes };
    },

    // «печатает…»: не сохраняется, просто рассылается остальным участникам; чаще раза в 1,5 с от одного соединения не принимается
    typing(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (!chat) throw new Fail("Чат не найден.");
      if (chat.systemKind === "info" || chat.systemKind === "favorites") return { sent: false };
      requireCanSend(chat, me);
      // kind: "voice" — человек записывает голосовое сообщение, "stop" — перестал (отмена или отправка); без kind — обычная печать
      const kind = data.kind === "voice" || data.kind === "stop" ? data.kind : "";
      const now = Date.now();
      if (kind !== "stop" && ws.typingAt && now - ws.typingAt < 1500) return { sent: false };
      if (kind !== "stop") ws.typingAt = now;
      const others = memberIds(chat.id).filter(id => id !== me.id);
      if (others.length) sendToUsers(others, { type: "typing", chatId: chat.id, login: me.login, ...(kind ? { kind } : {}) }, ws);
      return { sent: true };
    },

    pushSubscribe(ws, me, data) {
      try {
        return pushService.subscribe(me.id, data);
      } catch (error) {
        throw new Fail(error.message);
      }
    },

    fcmSubscribe(ws, me, data) {
      try {
        return pushService.subscribeFcm(me.id, data);
      } catch (error) {
        throw new Fail(error.message);
      }
    },

    fcmUnsubscribe(ws, me, data) {
      try {
        return pushService.unsubscribeFcm(me.id, data);
      } catch (error) {
        throw new Fail(error.message);
      }
    },

    // Настройки уведомлений аккаунта и исключения по чатам (для окна «Уведомления и звуки»)
    notifySettings(ws, me) { return notifyState(me); },

    notifySettingsSet(ws, me, data) {
      notifySettings.set(me.id, data);
      return notifyState(me);
    },

    // mode: "on" | "off" | null (убрать исключение). Только личные чаты и группы, в которых состоит пользователь.
    notifyException(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (!chat || chat.systemKind || (chat.type !== "dm" && chat.type !== "group")) throw new Fail("Для этого чата уведомления не настраиваются.");
      if (data.mode !== null && data.mode !== "on" && data.mode !== "off") throw new Fail("Некорректный режим уведомлений.");
      notifySettings.setException(me.id, chat.id, data.mode);
      return notifyState(me);
    },

    pushUnsubscribe(ws, me, data) {
      try {
        return pushService.unsubscribe(me.id, data);
      } catch (error) {
        throw new Fail(error.message);
      }
    },

    profileLink(ws, me) {
      let profile = sql("SELECT token FROM profile_links WHERE user_id = ?").get(me.id);

      if (!profile) {
        for (let i = 0; i < 5 && !profile; i++) {
          const token = crypto.randomBytes(32).toString("base64url");
          sql("INSERT OR IGNORE INTO profile_links (user_id, token, created_at) VALUES (?, ?, ?)")
            .run(me.id, token, Date.now());
          profile = sql("SELECT token FROM profile_links WHERE user_id = ?").get(me.id);
        }
      }

      if (!profile) throw new Fail("Не удалось создать ссылку профиля.");
      return { url: "https://xm.avorerxml.ru/?profile=" + profile.token };
    },

    openProfile(ws, me, data) {
      const profile = getProfile(data.token);
      return ACTIONS.openDm(ws, me, { login: profile.login });
    },

    logout(ws, me) {
      sql("DELETE FROM sessions WHERE token_hash = ?").run(ws.session);
      ws.session = null;
      ws.userId = null;
      markOfflineIfLast(me.id);
      return {};
    },

    whoami(ws, me) {
      const account = sql("SELECT email, email_verified_at FROM users WHERE id = ?").get(me.id);
      return {
        login: me.login,
        createdAt: me.created_at,
        email: account.email,
        emailVerified: account.email_verified_at !== null,
        groups: sql(`SELECT COUNT(*) AS n FROM members m JOIN chats c ON c.id = m.chat_id
          WHERE m.user_id = ? AND c.type = 'group'
            AND NOT EXISTS (SELECT 1 FROM system_chats sc WHERE sc.chat_id = c.id)`).get(me.id).n
      };
    },

    users(ws, me, data) {
      const query = cleanLogin(data.query).slice(0, 24);
      const online = onlineIds();
      const rows = sql("SELECT id, login, last_seen FROM users WHERE id != ? AND instr(login, ?) > 0 ORDER BY login LIMIT 200").all(me.id, query);
      return { users: rows.map(u => ({
        login: u.login,
        online: online.has(u.id),
        lastSeen: u.last_seen ?? null
      })) };
    },

    dialogs(ws, me) {
      const rows = sql(`SELECT c.id, c.type, c.name,
        sc.kind AS systemKind, sc.owner_id AS systemOwnerId,
        (SELECT COUNT(*) FROM messages msg WHERE msg.chat_id = c.id
          AND COALESCE(msg.sender_id, -1) != ?
          AND msg.id > COALESCE((SELECT last_read_message_id FROM chat_reads
            WHERE chat_id = c.id AND user_id = ?), 0)) AS unread,
        COALESCE((SELECT MAX(id) FROM messages WHERE chat_id = c.id), 0) AS lastMessageId,
        COALESCE((SELECT MAX(created_at) FROM messages WHERE chat_id = c.id), 0) AS lastMessageAt,
        COALESCE((SELECT CASE WHEN m.text='' AND s.message_id IS NOT NULL THEN 'Стикер' WHEN m.text='' AND EXISTS (SELECT 1 FROM message_attachments a JOIN media_files f ON f.id = a.media_id WHERE a.message_id = m.id AND f.original_name GLOB 'voice_[0-9]*') THEN 'Голосовое сообщение' ELSE m.text END
          FROM messages m LEFT JOIN message_stickers s ON s.message_id=m.id WHERE m.chat_id=c.id ORDER BY m.id DESC LIMIT 1), '') AS lastMessage
        FROM chats c
        JOIN members m ON m.chat_id = c.id
        LEFT JOIN system_chats sc ON sc.chat_id = c.id
        WHERE m.user_id = ? AND (c.type = 'dm' OR sc.kind = 'info')
        ORDER BY unread DESC, lastMessageAt DESC,
          CASE sc.kind WHEN 'info' THEN 0 WHEN 'favorites' THEN 1 ELSE 2 END,
          c.id DESC`).all(me.id, me.id, me.id);
      return { dialogs: rows.map(row => ({
        ...describe(me, row),
        unread: row.unread, lastMessageId: row.lastMessageId, lastMessageAt: row.lastMessageAt, lastMessage: row.lastMessage
      })) };
    },

    openDm(ws, me, data) {
      const peer = findUser(data.login);
      if (peer.id === me.id) throw new Fail("Нельзя открыть диалог с самим собой.");
      const key = Math.min(me.id, peer.id) + ":" + Math.max(me.id, peer.id);
      let chat = sql("SELECT id, type, name FROM chats WHERE dm_key = ?").get(key);
      if (!chat) {
        const id = Number(sql("INSERT INTO chats (type, dm_key) VALUES ('dm', ?)").run(key).lastInsertRowid);
        const add = sql("INSERT INTO members (chat_id, user_id) VALUES (?, ?)");
        add.run(id, me.id);
        add.run(id, peer.id);
        sql("INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, 0)").run(id, me.id);
        sql("INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, 0)").run(id, peer.id);
        chat = { id, type: "dm" };
      }
      markRead(chat.id, me.id, null, ws);
      return { chat: describe(me, chat), ...history(chat.id) };
    },

    groups(ws, me) {
      const rows = sql(`SELECT c.id, c.name,
        (SELECT COUNT(*) FROM members x WHERE x.chat_id = c.id) AS count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.chat_id = c.id AND msg.sender_id != ?
          AND msg.id > COALESCE((SELECT last_read_message_id FROM chat_reads
            WHERE chat_id = c.id AND user_id = ?), 0)) AS unread,
        COALESCE((SELECT MAX(id) FROM messages WHERE chat_id = c.id), 0) AS lastMessageId,
        COALESCE((SELECT MAX(created_at) FROM messages WHERE chat_id = c.id), 0) AS lastMessageAt,
        COALESCE((SELECT CASE WHEN m.text='' AND s.message_id IS NOT NULL THEN 'Стикер' WHEN m.text='' AND EXISTS (SELECT 1 FROM message_attachments a JOIN media_files f ON f.id = a.media_id WHERE a.message_id = m.id AND f.original_name GLOB 'voice_[0-9]*') THEN 'Голосовое сообщение' ELSE m.text END
          FROM messages m LEFT JOIN message_stickers s ON s.message_id=m.id WHERE m.chat_id=c.id ORDER BY m.id DESC LIMIT 1), '') AS lastMessage
        FROM chats c JOIN members m ON m.chat_id = c.id
        WHERE m.user_id = ? AND c.type = 'group'
          AND NOT EXISTS (SELECT 1 FROM system_chats sc WHERE sc.chat_id = c.id)
        ORDER BY c.name_key`).all(me.id, me.id, me.id);
      return { groups: rows.map(row => ({ ...groupSummary({ id: row.id, type: "group", name: row.name }, me),
        count: row.count, unread: row.unread, lastMessageId: row.lastMessageId,
        lastMessageAt: row.lastMessageAt, lastMessage: row.lastMessage })) };
    },

    createGroup(ws, me, data) {
      const name = String(data.name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
      if (name.length < 1 || name.length > 32) throw new Fail("Название группы: от 1 до 32 символов.");
      const key = name.toLowerCase();
      if (RESERVED_GROUP_NAMES.has(key)) throw new Fail("Это название занято системным чатом.");
      if (sql("SELECT 1 FROM chats WHERE name_key = ?").get(key)) throw new Fail("Такое название уже занято.");
      const id = Number(sql("INSERT INTO chats (type, name, name_key) VALUES ('group', ?, ?)").run(name, key).lastInsertRowid);
      const now = Date.now();
      sql("INSERT INTO members (chat_id, user_id) VALUES (?, ?)").run(id, me.id);
      sql("INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, 0)").run(id, me.id);
      sql("INSERT INTO group_settings (chat_id, admins_only, updated_at) VALUES (?, 0, ?)").run(id, now);
      sql("INSERT INTO group_roles (chat_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)").run(id, me.id, now);
      return { chat: groupSummary({ id, type: "group", name }, me), messages: [], more: false };
    },

    openGroup(ws, me, data) {
      const key = String(data.name ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const chat = sql(`SELECT c.id, c.type, c.name FROM chats c
        JOIN members m ON m.chat_id = c.id
        WHERE c.name_key = ? AND m.user_id = ? AND c.type = 'group'
          AND NOT EXISTS (SELECT 1 FROM system_chats sc WHERE sc.chat_id = c.id)`).get(key, me.id);
      if (!chat) throw new Fail("У тебя нет такой группы.");
      markRead(chat.id, me.id, null, ws);
      return { chat: describe(me, chat), ...history(chat.id) };
    },

    open(ws, me, data) { // повторное открытие после обрыва связи
      const chat = myChat(me, data.chatId);
      markRead(chat.id, me.id, null, ws);
      return { chat: describe(me, chat), ...history(chat.id) };
    },

    history(ws, me, data) {
      return history(myChat(me, data.chatId).id, data.before);
    },

    read(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (!Number.isSafeInteger(data.messageId) || data.messageId < 1) {
        throw new Fail("Некорректный ID сообщения.");
      }
      const lastReadMessageId = markRead(chat.id, me.id, data.messageId, ws);
      return { chatId: chat.id, lastReadMessageId };
    },

    createInvite(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      requireGroupInviter(chat, me);
      const hours = data.expiresInHours;
      const maxUses = data.maxUses;

      if (hours !== undefined && hours !== null &&
          (!Number.isSafeInteger(hours) || hours < 1 || hours > 8760))
        throw new Fail("Срок действия должен быть от 1 часа до 365 дней.");
      if (maxUses !== undefined && maxUses !== null &&
          (!Number.isSafeInteger(maxUses) || maxUses < 1 || maxUses > 1000))
        throw new Fail("Лимит использований должен быть от 1 до 1000.");

      const token = crypto.randomBytes(32).toString("base64url");
      const now = Date.now();
      const expiresAt = hours == null ? null : now + hours * 3600000;
      const limit = maxUses == null ? null : maxUses;

      sql(`INSERT INTO group_invites
        (chat_id, token_hash, created_by, created_at, expires_at, max_uses)
        VALUES (?, ?, ?, ?, ?, ?)`)
        .run(chat.id, sha(token), me.id, now, expiresAt, limit);

      return {
        url: "https://xm.avorerxml.ru/?invite=" + token,
        createdAt: now,
        expiresAt,
        maxUses: limit,
        usesCount: 0
      };
    },

    listInvites(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      requireGroupAdmin(chat, me);
      const now = Date.now();
      const rows = sql(`SELECT id, created_at AS createdAt, expires_at AS expiresAt,
        max_uses AS maxUses, uses_count AS usesCount, revoked_at AS revokedAt
        FROM group_invites WHERE chat_id = ? ORDER BY created_at DESC`).all(chat.id);

      return { invites: rows.map(row => ({
        ...row,
        revoked: row.revokedAt !== null,
        expired: row.expiresAt !== null && row.expiresAt <= now,
        exhausted: row.maxUses !== null && row.usesCount >= row.maxUses
      })) };
    },

    revokeInvite(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      requireGroupAdmin(chat, me);
      const id = Number(data.inviteId);
      if (!Number.isSafeInteger(id) || id < 1) throw new Fail("Некорректный идентификатор ссылки.");
      const result = sql(`UPDATE group_invites SET revoked_at = ?
        WHERE id = ? AND chat_id = ? AND revoked_at IS NULL`).run(Date.now(), id, chat.id);
      if (!result.changes) throw new Fail("Активная ссылка не найдена.");
      return { revoked: true, inviteId: id };
    },

    checkInvite(ws, me, data) {
      const invite = getInvite(data.token);
      checkInviteActive(invite);
      const alreadyMember = memberIds(invite.chat_id).includes(me.id);
      const count = sql("SELECT COUNT(*) AS n FROM members WHERE chat_id = ?").get(invite.chat_id).n;
      const avatar = sql("SELECT media_id FROM group_avatars WHERE chat_id = ?").get(invite.chat_id);
      return {
        chat: { id: invite.chat_id, type: "group", name: invite.group_name,
          avatarUrl: avatar ? "/media/group-avatar/" + invite.chat_id + "?v=" + avatar.media_id + "&invite=" + data.token : null },
        membersCount: count,
        alreadyMember,
        expiresAt: invite.expires_at,
        maxUses: invite.max_uses,
        usesCount: invite.uses_count,
        remainingUses: invite.max_uses === null ? null : invite.max_uses - invite.uses_count
      };
    },

    joinByInvite(ws, me, data) {
      let invite, chat, previousMembers;
      db.exec("BEGIN IMMEDIATE");
      try {
        invite = getInvite(data.token);
        checkInviteActive(invite);
        if (invite.group_type !== "group") throw new Fail("Приглашение ведёт не в группу.");
        if (memberIds(invite.chat_id).includes(me.id))
          throw new Fail("Ты уже состоишь в этой группе.", "already_member");

        chat = { id: invite.chat_id, type: "group", name: invite.group_name };
        previousMembers = memberIds(chat.id);

        sql("INSERT INTO members (chat_id, user_id) VALUES (?, ?)").run(chat.id, me.id);
        const last = sql("SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_id = ?").get(chat.id).id;
        sql(`INSERT INTO chat_reads (chat_id, user_id, last_read_message_id)
          VALUES (?, ?, ?)`).run(chat.id, me.id, last);

        const updated = sql(`UPDATE group_invites SET uses_count = uses_count + 1
          WHERE id = ? AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > ?)
          AND (max_uses IS NULL OR uses_count < max_uses)`).run(invite.id, Date.now());
        if (updated.changes !== 1)
          throw new Fail("Ссылка больше недействительна.", "invite_unavailable");

        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }

      sendToUsers([me.id], { type: "invited", chat: describe(me, chat), by: me.login }, ws);
      sendToUsers(previousMembers, {
        type: "group_event", chatId: chat.id, chat: chat.name,
        text: me.login + " вступил в группу по ссылке"
      });
      return { chat: describe(me, chat), joined: true };
    },

    invite(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      requireGroupInviter(chat, me);
      const user = findUser(data.login);
      if (memberIds(chat.id).includes(user.id)) throw new Fail(user.login + " уже в группе.");
      sql("INSERT INTO members (chat_id, user_id) VALUES (?, ?)").run(chat.id, user.id);
      const last = sql("SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_id = ?").get(chat.id).id;
      sql("INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, ?)")
        .run(chat.id, user.id, last);
      sendToUsers([user.id], { type: "invited", chat: describe({ id: user.id }, chat), by: me.login });
      sendToUsers(memberIds(chat.id).filter(id => id !== user.id), { type: "group_event", chatId: chat.id, chat: chat.name, text: me.login + " пригласил " + user.login }, ws);
      return { login: user.login };
    },

    setGroupRole(ws, me, data) {
      const chat = myGroup(me, data.chatId), actorRole = requireGroupAdmin(chat, me);
      const user = findUser(data.login);
      if (!memberIds(chat.id).includes(user.id)) throw new Fail("Участник не найден.", "member_not_found");
      if (groupRole(chat.id, user.id) === "owner") throw new Fail("Роль владельца нельзя изменить этим способом.");
      const role = data.role, targetRole = groupRole(chat.id, user.id);
      if (!["admin", "moderator", "member"].includes(role)) throw new Fail("Неизвестная роль.");
      if (actorRole === "admin" && (role === "admin" || targetRole === "admin")) throw new Fail("Назначать администраторов может только владелец.", "forbidden");
      if (role === "member") sql("DELETE FROM group_roles WHERE chat_id = ? AND user_id = ?").run(chat.id, user.id);
      else sql("INSERT INTO group_roles (chat_id, user_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(chat_id,user_id) DO UPDATE SET role=excluded.role, created_at=excluded.created_at").run(chat.id, user.id, role, Date.now());
      notifyGroupUpdated(chat.id);
      return { login: user.login, role };
    },

    updateGroupSettings(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      const changesSending = data.adminsOnly !== undefined, changesInviting = data.membersCanInvite !== undefined;
      if (!changesSending && !changesInviting) throw new Fail("Укажи режим отправки сообщений.");
      if (changesSending && typeof data.adminsOnly !== "boolean") throw new Fail("Укажи режим отправки сообщений.");
      if (changesInviting && typeof data.membersCanInvite !== "boolean") throw new Fail("Укажи, могут ли обычные участники приглашать.");
      // право на отправку меняют владелец и администраторы, право приглашать — ещё и модераторы; проверяем всё до записи
      if (changesSending) requireGroupAdmin(chat, me);
      if (changesInviting) requireGroupManager(chat, me);
      if (changesSending) sql("UPDATE group_settings SET admins_only = ?, updated_at = ? WHERE chat_id = ?").run(data.adminsOnly ? 1 : 0, Date.now(), chat.id);
      if (changesInviting) sql("UPDATE group_settings SET members_can_invite = ?, updated_at = ? WHERE chat_id = ?").run(data.membersCanInvite ? 1 : 0, Date.now(), chat.id);
      notifyGroupUpdated(chat.id);
      const current = sql("SELECT admins_only, members_can_invite FROM group_settings WHERE chat_id = ?").get(chat.id);
      return { adminsOnly: !!current?.admins_only, membersCanInvite: !!current?.members_can_invite };
    },

    removeGroupMember(ws, me, data) {
      const chat = myGroup(me, data.chatId), actorRole = requireGroupAdmin(chat, me);
      const user = findUser(data.login);
      if (user.id === me.id) throw new Fail("Для выхода используй команду выхода из группы.");
      if (!memberIds(chat.id).includes(user.id)) throw new Fail("Участник не найден.", "member_not_found");
      const targetRole = groupRole(chat.id, user.id);
      if (targetRole === "owner" || (actorRole === "admin" && targetRole === "admin")) throw new Fail("Нельзя удалить этого участника.", "forbidden");
      sql("DELETE FROM members WHERE chat_id = ? AND user_id = ?").run(chat.id, user.id);
      sql("DELETE FROM group_roles WHERE chat_id = ? AND user_id = ?").run(chat.id, user.id);
      sql("DELETE FROM chat_reads WHERE chat_id = ? AND user_id = ?").run(chat.id, user.id);
      sendToUsers([user.id], { type: "left", chatId: chat.id, chat: chat.name, removed: true });
      sendToUsers(memberIds(chat.id), { type: "group_event", chatId: chat.id, chat: chat.name, text: me.login + " удалил " + user.login + " из группы" });
      notifyGroupUpdated(chat.id);
      return { login: user.login, removed: true };
    },

    transferGroupOwnership(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      if (chat.role !== "owner") throw new Fail("Передать владельца может только текущий владелец.", "forbidden");
      const user = findUser(data.login);
      if (user.id === me.id || !memberIds(chat.id).includes(user.id)) throw new Fail("Новый владелец должен быть другим участником группы.");
      db.exec("BEGIN IMMEDIATE");
      try {
        sql("DELETE FROM group_roles WHERE chat_id = ? AND user_id = ?").run(chat.id, user.id);
        sql("INSERT INTO group_roles (chat_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?) ON CONFLICT(chat_id,user_id) DO UPDATE SET role='owner', created_at=excluded.created_at").run(chat.id, user.id, Date.now());
        sql("INSERT INTO group_roles (chat_id, user_id, role, created_at) VALUES (?, ?, 'admin', ?) ON CONFLICT(chat_id,user_id) DO UPDATE SET role='admin', created_at=excluded.created_at").run(chat.id, me.id, Date.now());
        db.exec("COMMIT");
      } catch (error) { db.exec("ROLLBACK"); throw error; }
      notifyGroupUpdated(chat.id);
      return { owner: user.login };
    },

    renameGroup(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      requireGroupAdmin(chat, me);
      const name = String(data.name ?? "").replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim();
      if (name.length < 1 || name.length > 32) throw new Fail("Название группы: от 1 до 32 символов.");
      const key = name.toLowerCase();
      if (RESERVED_GROUP_NAMES.has(key)) throw new Fail("Это название занято системным чатом.");
      if (sql("SELECT 1 FROM chats WHERE name_key = ? AND id != ?").get(key, chat.id)) throw new Fail("Такое название уже занято.");
      sql("UPDATE chats SET name = ?, name_key = ? WHERE id = ?").run(name, key, chat.id);
      notifyGroupUpdated(chat.id);
      return { name };
    },

    members(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      const online = onlineIds();
      const rows = sql("SELECT u.id, u.login, u.last_seen FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? ORDER BY CASE (SELECT role FROM group_roles gr WHERE gr.chat_id=m.chat_id AND gr.user_id=m.user_id) WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'moderator' THEN 2 ELSE 3 END, u.login").all(chat.id);
      return { name: chat.name, adminsOnly: !!sql("SELECT admins_only FROM group_settings WHERE chat_id = ?").get(chat.id)?.admins_only,
        membersCanInvite: !!sql("SELECT members_can_invite FROM group_settings WHERE chat_id = ?").get(chat.id)?.members_can_invite,
        members: rows.map(u => ({ login: u.login, role: groupRole(chat.id, u.id),
          online: online.has(u.id), lastSeen: u.last_seen ?? null })) };
    },

    leave(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      const wasOwner = chat.role === "owner";
      sql("DELETE FROM members WHERE chat_id = ? AND user_id = ?").run(chat.id, me.id);
      sql("DELETE FROM group_roles WHERE chat_id = ? AND user_id = ?").run(chat.id, me.id);
      sql("DELETE FROM chat_reads WHERE chat_id = ? AND user_id = ?").run(chat.id, me.id);
      const rest = memberIds(chat.id);
      if (!rest.length) {
        const mediaRows = chatMediaRows(chat.id);
        sql("DELETE FROM chats WHERE id = ?").run(chat.id);
        cleanupUnusedMessageMedia(mediaRows);
      } else if (wasOwner) {
        const successor = sql(`SELECT m.user_id FROM members m
          LEFT JOIN group_roles gr ON gr.chat_id = m.chat_id AND gr.user_id = m.user_id
          WHERE m.chat_id = ?
          ORDER BY CASE gr.role WHEN 'admin' THEN 0 WHEN 'moderator' THEN 1 ELSE 2 END, m.user_id
          LIMIT 1`).get(chat.id);
        sql(`INSERT INTO group_roles (chat_id, user_id, role, created_at)
          VALUES (?, ?, 'owner', ?)
          ON CONFLICT(chat_id, user_id) DO UPDATE SET role='owner', created_at=excluded.created_at`)
          .run(chat.id, successor.user_id, Date.now());
        notifyGroupUpdated(chat.id);
      }
      sendToUsers(rest, { type: "group_event", chatId: chat.id, chat: chat.name, text: me.login + " покинул группу" });
      sendToUsers([me.id], { type: "left", chatId: chat.id, chat: chat.name }, ws); // другие вкладки
      return { name: chat.name, deleted: !rest.length };
    },

    deleteDm(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (chat.type !== "dm" || chat.systemKind) throw new Fail("Удалять этим способом можно только обычные личные диалоги.");

      const participants = memberIds(chat.id);
      if (participants.length !== 2) throw new Fail("Некорректный состав личного диалога.");

      const mediaRows = chatMediaRows(chat.id);
      sql("DELETE FROM chats WHERE id = ?").run(chat.id);
      cleanupUnusedMessageMedia(mediaRows);
      sendToUsers(participants, { type: "chat_deleted", chatId: chat.id });

      return { deleted: true, chatId: chat.id };
    },

    deleteMessage(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (chat.systemKind === "info") {
        throw new Fail("Информационный канал доступен только для чтения.", "read_only");
      }
      const messageId = data.messageId;

      if (!Number.isSafeInteger(messageId) || messageId < 1) {
        throw new Fail("Некорректный ID сообщения.");
      }

      const message = sql(
        "SELECT id, sender_id FROM messages WHERE id = ? AND chat_id = ?"
      ).get(messageId, chat.id);

      if (!message) throw new Fail("Сообщение не найдено.", "message_not_found");
      if (message.sender_id !== me.id) {
        throw new Fail("Можно удалять только свои сообщения.", "not_message_owner");
      }

      const mediaRows = messageMediaRows(messageId);
      const deleted = sql(
        "DELETE FROM messages WHERE id = ? AND chat_id = ? AND sender_id = ?"
      ).run(messageId, chat.id, me.id);

      if (!deleted.changes) throw new Fail("Сообщение уже удалено.", "message_not_found");
      cleanupUnusedMessageMedia(mediaRows);

      // Событие получают все активные соединения участников, включая другие вкладки автора.
      sendToUsers(memberIds(chat.id), {
        type: "message_deleted",
        chatId: chat.id,
        messageId
      });

      return { deleted: true, chatId: chat.id, messageId };
    },

    send(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (chat.systemKind === "info") {
        throw new Fail("Информационный канал доступен только для чтения.", "read_only");
      }
      requireCanSend(chat, me);
      const text = typeof data.text === "string" ? data.text.trim() : "";
      const attachmentIds = data.attachmentIds === undefined ? [] : data.attachmentIds;
      if (!Array.isArray(attachmentIds) || attachmentIds.length > 10 || attachmentIds.some(id => !Number.isSafeInteger(id) || id < 1) || new Set(attachmentIds).size !== attachmentIds.length) throw new Fail("Некорректный список вложений.");
      const stickerId = data.stickerId;
      if (stickerId !== undefined && (!Number.isSafeInteger(stickerId) || stickerId < 1 ||
          text || attachmentIds.length || !stickers.canSend(me.id, stickerId))) throw new Fail("Стикер недоступен.", "sticker_not_found");
      if (!text && !attachmentIds.length && stickerId === undefined) throw new Fail("Пустое сообщение.");
      const replyTo = data.replyTo === undefined || data.replyTo === null ? null : data.replyTo;
      if (replyTo !== null) {
        if (!Number.isSafeInteger(replyTo) || replyTo < 1) throw new Fail("Некорректное сообщение для ответа.");
        if (!sql("SELECT 1 FROM messages WHERE id = ? AND chat_id = ?").get(replyTo, chat.id)) throw new Fail("Сообщение, на которое вы отвечаете, не найдено.", "reply_not_found");
      }

      const characters = Array.from(text);
      if (characters.length > TEXT_TOTAL_MAX) {
        throw new Fail("Текст сообщения не должен превышать " + TEXT_TOTAL_MAX + " символов.");
      }

      // Разбиваем по границе слова, когда рядом есть пробел или перенос строки.
      // Если подходящей границы нет, делим ровно по лимиту, не разрывая emoji.
      const parts = [];
      let offset = 0;
      while (offset < characters.length) {
        let end = Math.min(offset + TEXT_MAX, characters.length);
        if (end < characters.length) {
          const minEnd = offset + Math.floor(TEXT_MAX * 0.7);
          for (let i = end - 1; i >= minEnd; i--) {
            if (/\s/u.test(characters[i])) {
              end = i + 1;
              break;
            }
          }
        }
        parts.push(characters.slice(offset, end).join(""));
        offset = end;
      }

      if (!parts.length) parts.push("");
      const now = Date.now();
      ws.sent = (ws.sent || []).filter(time => now - time < 5000);
      // длинный текст считается по числу частей, иначе им можно обойти защиту от спама
      ws.parts = (ws.parts || []).filter(time => now - time < 5000);
      if (ws.sent.length >= 10 || ws.parts.length + parts.length > SEND_PARTS_MAX) {
        throw new Fail("Слишком часто. Подожди пару секунд.");
      }
      ws.sent.push(now);
      for (let i = 0; i < parts.length; i++) ws.parts.push(now);

      // Все части сохраняются одной транзакцией: при ошибке не останется половины текста.
      const messages = [];
      db.exec("BEGIN IMMEDIATE");
      try {
        if (attachmentIds.length) {
          const marks = attachmentIds.map(() => "?").join(",");
          const owned = sql("SELECT id FROM media_files WHERE owner_id = ? AND status = ? AND id IN (" + marks + ")").all(me.id, "ready", ...attachmentIds);
          if (owned.length !== attachmentIds.length) throw new Fail("Вложение не найдено или уже недоступно.");
          const used = sql("SELECT media_id FROM message_attachments WHERE media_id IN (" + marks + ")").all(...attachmentIds);
          if (used.length) throw new Fail("Вложение уже отправлено.");
        }
        for (const part of parts) {
          const result = sql("INSERT INTO messages (chat_id, sender_id, text, created_at, reply_to_id) VALUES (?, ?, ?, ?, ?)")
            .run(chat.id, me.id, part, Date.now(), messages.length ? null : replyTo);   // ответом помечается только первая часть длинного текста
          const messageId = Number(result.lastInsertRowid);
          if (stickerId !== undefined) stickers.attach(messageId, stickerId);
          if (!messages.length) for (let i = 0; i < attachmentIds.length; i++) {
            sql("INSERT INTO message_attachments (message_id, media_id, position, created_at) VALUES (?, ?, ?, ?)").run(messageId, attachmentIds[i], i, Date.now());
          }
          messages.push(withReadReceipts(sql(MESSAGE + " WHERE m.id = ?").get(messageId)));
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }

      const bot = chat.type === "dm"
        ? sql("SELECT u.id FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND u.account_type = 'ai'").get(chat.id)
        : null;
      if (bot && bot.id !== me.id && stickerId === undefined) {
        sql("INSERT INTO ai_jobs (chat_id, user_id, message_id, created_at) VALUES (?, ?, ?, ?)")
          .run(chat.id, me.id, messages[messages.length - 1].id, Date.now());
        if (aiBridgeHandler && aiBridgeHandler.isOnline()) {
          const botLogin = sql("SELECT login FROM users WHERE id = ?").get(bot.id)?.login;
          if (botLogin) sendToUsers([me.id], { type: "typing", chatId: chat.id, login: botLogin });
        }
      }

      const members = memberIds(chat.id);
      for (const message of messages) {
        for (const userId of members) {
          // для диалога у каждой стороны своё название — имя собеседника
          sendToUsers([userId], {
            type: "message", message, chat: describe({ id: userId }, chat)
          }, ws);
        }
      }

      // Старый фронтенд добавляет message из ответа сам. Остальные части
      // отправляем автору событиями после ответа, чтобы сохранить порядок и не менять фронтенд.
      if (messages.length > 1) {
        setImmediate(() => {
          for (const message of messages.slice(1)) {
            push(ws, { type: "message", message, chat: describe(me, chat) });
          }
        });
      }

      // Push не содержит текст сообщения и отправляется один раз на всю отправку.
      const recipients = members.filter(userId => userId !== me.id);
      if (recipients.length) {
        notifyUnlessViewing(recipients, {
          type: "message",
          chatId: chat.id,
          senderName: me.login
        }, { chatType: chat.type, chatName: chat.type === "group" ? chat.name : "", preview: previewOf(messages[0]) });
      }

      return { message: messages[0], messages };
    },

    forwardMessages(ws, me, data) {
      const source = myChat(me, data.sourceChatId);
      const target = myChat(me, data.targetChatId);
      requireCanSend(target, me);
      if (source.systemKind === "info") {
        throw new Fail("Нельзя пересылать сообщения из Информационного канала.", "forward_forbidden");
      }
      if (target.systemKind === "info") {
        throw new Fail("Информационный канал нельзя выбирать получателем.", "forward_forbidden");
      }
      if (source.id === target.id) {
        throw new Fail("Выбери другой чат для пересылки.", "invalid_target");
      }
      if (!Array.isArray(data.messageIds) || data.messageIds.length < 1 ||
          data.messageIds.length > FORWARD_MAX ||
          data.messageIds.some(id => !Number.isSafeInteger(id) || id < 1) ||
          new Set(data.messageIds).size !== data.messageIds.length) {
        throw new Fail("Некорректный список сообщений для пересылки.", "invalid_messages");
      }

      const now = Date.now();
      ws.sent = (ws.sent || []).filter(time => now - time < 5000);
      // каждое пересланное сообщение идёт в счёт: не больше FORWARD_MAX за 5 секунд
      ws.forwarded = (ws.forwarded || []).filter(time => now - time < 5000);
      if (ws.sent.length >= 10 || ws.forwarded.length + data.messageIds.length > FORWARD_MAX) {
        throw new Fail("Слишком часто. Подожди пару секунд.");
      }
      ws.sent.push(now);
      for (let i = 0; i < data.messageIds.length; i++) ws.forwarded.push(now);

      const placeholders = data.messageIds.map(() => "?").join(",");
      const originals = sql(MESSAGE + ` WHERE m.chat_id = ? AND m.id IN (${placeholders}) ORDER BY m.id`)
        .all(source.id, ...data.messageIds);
      if (originals.length !== data.messageIds.length) {
        throw new Fail("Одно или несколько сообщений уже недоступны.", "message_not_found");
      }

      // имя личного диалога — это логин собеседника, получателю пересылки его не показываем
      const sourceName = source.type === "dm" && !source.systemKind
        ? "Личный чат" : describe(me, source).name;
      const created = [];
      db.exec("BEGIN IMMEDIATE");
      try {
        for (const original of originals) {
          const forwardedLogin = original.forwardedFromLogin || original.from || "удалён";
          const forwardedChatName = original.forwardedFromChatName || sourceName;
          const result = sql(`INSERT INTO messages
            (chat_id, sender_id, text, created_at, forwarded_from_login, forwarded_from_chat_name)
            VALUES (?, ?, ?, ?, ?, ?)`).run(
              target.id, me.id, original.text, Date.now(),
              forwardedLogin, forwardedChatName
            );
          const newId = Number(result.lastInsertRowid);
          stickers.forward(original.id, newId);
          // фото и видео пересылаются ссылкой на тот же файл: копия не занимает места, а файл не удалится, пока он нужен хоть одному сообщению
          sql(`INSERT INTO message_attachments (message_id, media_id, position, created_at)
               SELECT ?, a.media_id, a.position, ? FROM message_attachments a
               JOIN media_files f ON f.id = a.media_id
               WHERE a.message_id = ? AND f.status = 'ready'`).run(newId, Date.now(), original.id);
          const message = withReadReceipts(sql(MESSAGE + " WHERE m.id = ?").get(newId));
          created.push(message);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }

      const recipients = memberIds(target.id).filter(userId => userId !== me.id);
      for (const message of created) {
        for (const userId of memberIds(target.id)) {
          sendToUsers([userId], {
            type: "message", message, chat: describe({ id: userId }, target)
          }, ws);
        }
      }
      if (recipients.length) {
        notifyUnlessViewing(recipients, {
          type: "message", chatId: target.id, senderName: me.login
        }, { chatType: target.type, chatName: target.type === "group" ? target.name : "", preview: previewOf(created[0]) });
      }
      return { messages: created };
    },

    async rename(ws, me, data) {
      const login = cleanLogin(data.login);
      if (!LOGIN_RE.test(login)) throw new Fail("Логин: 3–24 символа, латиница, цифры, точка, _ или -.");
      await confirmPassword(ws, me, data.password);
      if (sql("SELECT 1 FROM users WHERE login = ?").get(login)) throw new Fail("Этот логин занят.");
      sql("UPDATE users SET login = ? WHERE id = ?").run(login, me.id);
      for (const client of wss.clients) {
        if (client !== ws && sessionUser(client)) push(client, { type: "renamed", from: me.login, to: login });
      }
      broadcastPresence(me.id, true);
      return { login };
    },

    async emailCodeResend(ws, me, data) {
      if (typeof data.challengeId !== "string" || !/^[a-f0-9]{48}$/.test(data.challengeId)) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      const previous = sql(
        "SELECT * FROM email_challenges WHERE id = ? AND used_at IS NULL"
      ).get(data.challengeId);

      if (!previous || !["email_change", "password_change"].includes(previous.purpose) ||
          previous.user_id !== me.id || previous.expires_at <= Date.now() ||
          previous.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      if (previous.purpose === "password_change") {
        const account = sql(
          "SELECT email, email_verified_at FROM users WHERE id = ?"
        ).get(me.id);

        if (!account || !account.email || account.email_verified_at === null ||
            account.email.toLowerCase() !== previous.email) {
          throw new Fail("Заявка больше недействительна.", "invalid_challenge");
        }
      }

      return await createEmailChallenge({
        ws,
        purpose: previous.purpose,
        email: previous.email,
        userId: me.id
      });
    },

    async emailChangeStart(ws, me, data) {
      const email = normalizeEmail(data.email);
      if (!validEmail(email)) {
        throw new Fail("Укажи корректный адрес электронной почты.", "invalid_email");
      }

      await confirmPassword(ws, me, data.password);

      const current = sql("SELECT email, email_verified_at FROM users WHERE id = ?").get(me.id);
      if (current.email && current.email.toLowerCase() === email && current.email_verified_at !== null) {
        throw new Fail("Этот адрес уже привязан и подтверждён.", "email_unchanged");
      }

      const owner = sql(
        "SELECT id FROM users WHERE lower(email) = ? AND email_verified_at IS NOT NULL"
      ).get(email);
      if (owner && owner.id !== me.id) {
        throw new Fail("Этот email уже подтверждён в другом аккаунте.", "email_taken");
      }

      return await createEmailChallenge({
        ws,
        purpose: "email_change",
        email,
        userId: me.id
      });
    },

    emailChangeVerify(ws, me, data) {
      if (typeof data.challengeId !== "string" || !/^[a-f0-9]{48}$/.test(data.challengeId)) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      const pending = sql(
        "SELECT * FROM email_challenges WHERE id = ? AND purpose = 'email_change' AND used_at IS NULL"
      ).get(data.challengeId);

      if (!pending || pending.user_id !== me.id || pending.expires_at <= Date.now()) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      const owner = sql(
        "SELECT id FROM users WHERE lower(email) = ? AND email_verified_at IS NOT NULL"
      ).get(pending.email);
      if (owner && owner.id !== me.id) {
        throw new Fail("Этот email уже подтверждён в другом аккаунте.", "email_taken");
      }

      const challenge = verifyEmailChallenge(data.challengeId, "email_change", data.code);
      const result = sql(
        "UPDATE users SET email = ?, email_verified_at = ? WHERE id = ?"
      ).run(challenge.email, Date.now(), me.id);

      if (!result.changes) {
        throw new Fail("Аккаунт не найден.", "auth");
      }

      return { email: challenge.email, emailVerified: true };
    },

    async passwordChangeStart(ws, me, data) {
      await confirmPassword(ws, me, data.password);

      const account = sql(
        "SELECT email, email_verified_at FROM users WHERE id = ?"
      ).get(me.id);

      if (!account || !account.email || account.email_verified_at === null) {
        throw new Fail("Сначала привяжи и подтверди email в настройках профиля.", "email_required");
      }

      return await createEmailChallenge({
        ws,
        purpose: "password_change",
        email: account.email,
        userId: me.id
      });
    },

    async passwordChangeVerify(ws, me, data) {
      if (!validPassword(data.newPassword)) {
        throw new Fail("Новый пароль должен содержать от " + PASSWORD_MIN + " до 128 символов.");
      }

      if (typeof data.challengeId !== "string" || !/^[a-f0-9]{48}$/.test(data.challengeId)) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      const pending = sql(
        "SELECT * FROM email_challenges WHERE id = ? AND purpose = 'password_change' AND used_at IS NULL"
      ).get(data.challengeId);

      if (!pending || pending.user_id !== me.id || pending.expires_at <= Date.now()) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      const account = sql(
        "SELECT email, email_verified_at FROM users WHERE id = ?"
      ).get(me.id);

      if (!account || !account.email || account.email_verified_at === null ||
          account.email.toLowerCase() !== pending.email) {
        throw new Fail("Заявка больше недействительна.", "invalid_challenge");
      }

      verifyEmailChallenge(data.challengeId, "password_change", data.code, { consume: false });
      const passwordHash = await hashPassword(data.newPassword);

      if (!sessionUser(ws)) {
        throw new Fail("Сеанс завершён.", "auth");
      }

      const challenge = verifyEmailChallenge(data.challengeId, "password_change", data.code);
      sql("UPDATE users SET password = ? WHERE id = ?").run(passwordHash, me.id);
      sql("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(me.id, ws.session);

      for (const client of wss.clients) {
        if (client !== ws && client.userId === me.id) {
          client.session = null;
          client.userId = null;
          push(client, { type: "kicked" });
        }
      }

      return { email: challenge.email };
    },

    async passwd(ws, me, data) {
      if (!validPassword(data.next)) throw new Fail("Новый пароль: от " + PASSWORD_MIN + " до 128 символов.");
      await confirmPassword(ws, me, data.password);
      const hash = await hashPassword(data.next);
      if (!sessionUser(ws)) throw new Fail("Сеанс завершён.", "auth");
      sql("UPDATE users SET password = ? WHERE id = ?").run(hash, me.id);
      sql("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(me.id, ws.session);
      for (const client of wss.clients) {
        if (client !== ws && client.userId === me.id) {
          client.session = null;
          client.userId = null;
          push(client, { type: "kicked" });
        }
      }
      return {};
    }
  };

  const infoChatId = sql("SELECT chat_id FROM system_chats WHERE kind = 'info'").get()?.chat_id;
  let infoBroadcastCursor = infoChatId
    ? sql("SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_id = ?").get(infoChatId).id
    : 0;
  // ИИ: «печатает», пока есть задание и мост на связи; смена доступности моста рассылается всем подключённым
  let aiOnlineSeen = null;
  const aiPoll = setInterval(() => {
    if (!aiBridgeHandler) return;
    const online = aiBridgeHandler.isOnline();
    if (online !== aiOnlineSeen) {
      if (aiOnlineSeen !== null) for (const client of wss.clients) push(client, { type: "ai_status", online });
      aiOnlineSeen = online;
    }
    if (!online) return;
    for (const job of aiBridgeHandler.activeJobs()) {
      sendToUsers([job.userId], { type: "typing", chatId: job.chatId, login: job.botLogin });
    }
  }, 3000);
  const channelPoll = setInterval(() => {
    if (!infoChatId) return;
    const rows = sql(MESSAGE + " WHERE m.chat_id = ? AND m.id > ? ORDER BY m.id LIMIT 100")
      .all(infoChatId, infoBroadcastCursor);
    for (const row of rows) {
      infoBroadcastCursor = row.id;
      sendToUsers(memberIds(infoChatId), {
        type: "message",
        message: withReadReceipts(row),
        chat: {
          id: infoChatId, type: "info", name: "Информационный канал",
          canSend: false, canForwardTo: false, notificationsEnabled: false
        }
      });
    }
  }, 1000);
  channelPoll.unref();

  async function confirmPassword(ws, me, password) {
    const forgive = attempt(ws, me.login);
    if (typeof password !== "string" || password.length > 128 || !await checkPassword(password, me.password)) throw new Fail("Неверный текущий пароль.");
    forgive();
    if (!sessionUser(ws)) throw new Fail("Сеанс завершён.", "auth"); // пока считали, сеанс могли отозвать
  }

  async function handle(ws, data) {
    if (["register", "registerStart", "registerVerify"].includes(data.type) &&
        ws.origin === "https://xm.avorerxml.ru") {

      if (data.type === "register") {
        throw new Fail("Используй регистрацию с подтверждением email.", "email_verification_required");
      }

      if (data.type === "registerStart") {
        const login = cleanLogin(data.login);
        const password = typeof data.password === "string" ? data.password : "";
        const email = normalizeEmail(data.email);

        if (!LOGIN_RE.test(login)) {
          throw new Fail("Логин: 3–24 символа, латиница, цифры, точка, _ или -.");
        }
        if (!validPassword(password)) {
          throw new Fail("Пароль должен содержать от " + PASSWORD_MIN + " до 128 символов.");
        }
        if (!validEmail(email)) {
          throw new Fail("Укажи корректный адрес электронной почты.", "invalid_email");
        }

        attempt(ws, login);

        if (sql("SELECT 1 FROM users WHERE login = ?").get(login)) {
          throw new Fail("Этот логин уже занят.", "login_taken");
        }
        if (sql("SELECT 1 FROM users WHERE lower(email) = ? AND email_verified_at IS NOT NULL").get(email)) {
          throw new Fail("Этот email уже подтверждён в другом аккаунте.", "email_taken");
        }

        const passwordHash = await hashPassword(password);
        return await createEmailChallenge({
          ws,
          purpose: "registration",
          email,
          payload: { login, passwordHash }
        });
      }

      if (data.type === "registerVerify") {
        const challenge = verifyEmailChallenge(data.challengeId, "registration", data.code);
        let payload;
        try {
          payload = JSON.parse(challenge.payload || "");
        } catch {
          throw new Fail("Заявка на регистрацию недействительна.", "invalid_challenge");
        }

        const login = cleanLogin(payload.login);
        const passwordHash = payload.passwordHash;

        if (!LOGIN_RE.test(login) || typeof passwordHash !== "string" || !passwordHash) {
          throw new Fail("Заявка на регистрацию недействительна.", "invalid_challenge");
        }

        attempt(ws, login);

        let result;
        db.exec("BEGIN IMMEDIATE");
        try {
          result = sql(`INSERT INTO users
            (login, password, created_at, email, email_verified_at)
            VALUES (?, ?, ?, ?, ?)`)
            .run(login, passwordHash, Date.now(), challenge.email, Date.now());
          ensureUserSystemChats(db, Number(result.lastInsertRowid));
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          if (String(error.message).includes("UNIQUE constraint failed")) {
            if (sql("SELECT 1 FROM users WHERE login = ?").get(login)) {
              throw new Fail("Этот логин уже занят.", "login_taken");
            }
            throw new Fail("Этот email уже подтверждён в другом аккаунте.", "email_taken");
          }
          throw error;
        }

        return { login, token: openSession(ws, Number(result.lastInsertRowid)) };
      }
    }

    if (data.type === "emailCodeResend" &&
        ws.origin === "https://xm.avorerxml.ru" &&
        ((challengeId) => {
          if (typeof challengeId !== "string" || !/^[a-f0-9]{48}$/.test(challengeId)) return true;
          const challenge = sql("SELECT purpose FROM email_challenges WHERE id = ?").get(challengeId);
          return !challenge || challenge.purpose === "registration";
        })(data.challengeId)) {
      const challengeId = data.challengeId;
      if (typeof challengeId !== "string" || !/^[a-f0-9]{48}$/.test(challengeId)) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      const previous = sql(
        "SELECT * FROM email_challenges WHERE id = ? AND used_at IS NULL"
      ).get(challengeId);

      if (!previous || previous.purpose !== "registration" ||
          previous.expires_at <= Date.now() ||
          previous.attempts >= EMAIL_CODE_MAX_ATTEMPTS) {
        throw new Fail("Заявка не найдена или срок её действия истёк.", "invalid_challenge");
      }

      let payload;
      try {
        payload = JSON.parse(previous.payload || "");
      } catch {
        throw new Fail("Заявка на регистрацию недействительна.", "invalid_challenge");
      }

      return await createEmailChallenge({
        ws,
        purpose: "registration",
        email: previous.email,
        userId: previous.user_id,
        payload
      });
    }

    if (data.type === "forgotPasswordStart") {
      const email = normalizeEmail(data.email);
      if (!validEmail(email)) {
        throw new Fail("Укажи корректный адрес электронной почты.", "invalid_email");
      }

      return await startPasswordReset(ws, email);
    }

    if (data.type === "forgotPasswordReset") {
      if (!validPassword(data.newPassword)) {
        throw new Fail("Новый пароль должен содержать от " + PASSWORD_MIN + " до 128 символов.");
      }

      const pending = verifyEmailChallenge(
        data.challengeId,
        "password_reset",
        data.code,
        { consume: false }
      );

      if (!pending.user_id) {
        throw new Fail("Неверный или просроченный код.", "invalid_code");
      }

      const user = sql(
        "SELECT id FROM users WHERE id = ? AND lower(email) = ? AND email_verified_at IS NOT NULL"
      ).get(pending.user_id, pending.email);

      if (!user) {
        throw new Fail("Неверный или просроченный код.", "invalid_code");
      }

      const passwordHash = await hashPassword(data.newPassword);
      const challenge = verifyEmailChallenge(data.challengeId, "password_reset", data.code);
      if (challenge.user_id !== user.id || challenge.email !== pending.email) {
        throw new Fail("Неверный или просроченный код.", "invalid_code");
      }

      sql("UPDATE users SET password = ? WHERE id = ?").run(passwordHash, user.id);
      sql("DELETE FROM sessions WHERE user_id = ?").run(user.id);

      for (const client of wss.clients) {
        if (client.userId === user.id) {
          client.session = null;
          client.userId = null;
          push(client, { type: "kicked" });
        }
      }

      markOfflineIfLast(user.id);
      return {};
    }

    if (data.type === "login") {
      const login = cleanLogin(data.login), password = typeof data.password === "string" ? data.password : "";
      if (login.length > 24 || password.length > 128) throw new Fail("Неверный логин или пароль.");
      const forgive = attempt(ws, login);
      const user = sql("SELECT id, login, password, account_type FROM users WHERE login = ?").get(login);
      const ok = await checkPassword(password, user ? user.password : await dummyHash);
      if (!user || user.account_type === "ai" || !ok) throw new Fail("Неверный логин или пароль.");
      // пока проверяли пароль, его могли сменить или удалить пользователя
      if (!sql("SELECT 1 FROM users WHERE id = ? AND password = ? AND account_type = 'user'").get(user.id, user.password)) throw new Fail("Неверный логин или пароль.");
      forgive();
      return { login: user.login, token: openSession(ws, user.id) };
    }
    if (data.type === "resume") {
      const previousUserId = ws.userId;
      const previousUser = sessionUser(ws);
      ws.session = sha(String(data.token));
      const user = sessionUser(ws);

      if (!user) {
        ws.session = null;
        ws.userId = null;
        markOfflineIfLast(previousUserId, ws);
        throw new Fail("Сеанс истёк, войди заново.", "auth");
      }

      const wasOnline = previousUser?.id === user.id ||
        [...wss.clients].some(client => client !== ws && sessionUser(client)?.id === user.id);

      ws.userId = user.id;
      touchSession(ws.session);

      if (previousUserId && previousUserId !== user.id) {
        markOfflineIfLast(previousUserId, ws);
      }
      if (!wasOnline) broadcastPresence(user.id, true);

      return { login: user.login };
    }
    if (data.type === "checkProfile") {
      const profile = getProfile(data.token);
      return { profile: { login: profile.login } };
    }

    const me = sessionUser(ws);
    if (!me) throw new Fail("Нужно войти.", "auth");
    if (!Object.hasOwn(ACTIONS, data.type)) throw new Fail("Неизвестный запрос.");
    return ACTIONS[data.type](ws, me, data);
  }

  wss.on("connection", ws => {
    ws.alive = true;
    let queue = Promise.resolve(), waiting = 0;
    ws.on("pong", () => { ws.alive = true; });
    ws.on("error", () => {});
    ws.on("message", raw => {
      // большие пакеты нужны только для длинных сообщений, то есть после входа
      if (!ws.userId && raw.length > ANON_PAYLOAD_MAX) return ws.close(1009);
      let data;
      try { data = JSON.parse(raw); } catch (e) { return ws.close(1008); }
      if (!data || typeof data !== "object" || ++waiting > 20) return ws.close(1008);
      queue = queue.then(async () => { // запросы одного соединения выполняются по очереди
        try {
          const result = await handle(ws, data);
          push(ws, { ...result, type: "reply", rid: data.rid, ok: true });
        } catch (error) {
          const known = error instanceof Fail || error instanceof StickerError;
          if (!known) console.error(error);
          push(ws, { type: "reply", rid: data.rid, ok: false, code: known ? error.code : "error",
            error: known ? error.message : "Ошибка на сервере." });
        } finally { waiting--; }
      });
    });
    ws.on("close", () => {
      const userId = ws.userId;
      ws.session = null;
      ws.userId = null;
      markOfflineIfLast(userId, ws);
    });
  });

  // пинг держит соединение живым через Cloudflare и убирает «мёртвые»
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.alive) { ws.terminate(); continue; }
      if (ws.session && !sessionUser(ws)) {
        const userId = ws.userId;
        ws.session = null;
        ws.userId = null;
        push(ws, { type: "kicked" });
        markOfflineIfLast(userId, ws);
      }
      else touchSession(ws.session); // открытое соединение тоже считается использованием
      ws.alive = false;
      ws.ping();
    }
  }, 30000);

  async function close() {
    clearInterval(heartbeat);
    clearInterval(channelPoll);
    clearInterval(aiPoll);
    for (const ws of wss.clients) ws.terminate();
    await Promise.all([
      telegram.close(),
      new Promise(done => wss.close(done)),
      new Promise(done => server.close(done))
    ]);
  }

  return { server, close };
}

module.exports = { createServer };

if (require.main === module) {
  const config = loadConfig();
  const port = Number(config.port) || 3000;
  createServer({ allowedOrigins: config.allowedOrigins }).server.listen(port, "127.0.0.1", () => {
    console.log("AVORERXM работает: http://localhost:" + port);
  });
}
