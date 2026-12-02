// Сервер AVORERXM: всё общение идёт по WebSocket (/ws).
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { WebSocketServer } = require("ws");
const { openDb, hashPassword, checkPassword, cleanLogin, validPassword, LOGIN_RE, PASSWORD_MIN } = require("./db");

const SESSION_MS = 30 * 24 * 3600 * 1000;
const PAGE = 50;
const TEXT_MAX = 2000;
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

function createServer({ db = openDb(), allowedOrigins = [] } = {}) {
  const sql = text => db.prepare(text);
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

  /* ---------- HTTP: проверка живости и локальный просмотр сайта ---------- */
  const server = http.createServer((req, res) => {
    let name;
    try { name = decodeURIComponent(new URL(req.url, "http://x").pathname); } catch (e) { res.writeHead(400).end(); return; }
    if (name === "/health") { res.writeHead(200, { "Content-Type": "text/plain" }).end("ok"); return; }
    const file = path.join(WEB, name === "/" ? "index.html" : name);
    if (!file.startsWith(WEB + path.sep)) { res.writeHead(404).end(); return; }
    fs.readFile(file, (error, data) => {
      if (error) { res.writeHead(404).end("not found"); return; }
      res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream", "X-Content-Type-Options": "nosniff" }).end(data);
    });
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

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
    const chat = sql(`SELECT c.id, c.type, c.name FROM chats c JOIN members m ON m.chat_id = c.id
                      WHERE c.id = ? AND m.user_id = ?`).get(Number(chatId) || 0, me.id);
    if (!chat) throw new Fail("Чат недоступен.", "no_chat");
    return chat;
  }

  function myGroup(me, chatId) {
    const chat = myChat(me, chatId);
    if (chat.type !== "group") throw new Fail("Это не группа.");
    return chat;
  }

  function describe(me, chat) {
    if (chat.type === "group") return { id: chat.id, type: "group", name: chat.name };
    const peer = sql("SELECT u.login FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? AND m.user_id != ?").get(chat.id, me.id);
    return { id: chat.id, type: "dm", name: peer ? peer.login : "удалён" };
  }

  const MESSAGE = `SELECT m.id, m.chat_id AS chatId, m.sender_id AS senderId,
                   m.text, m.created_at AS time, u.login AS "from"
                   FROM messages m LEFT JOIN users u ON u.id = m.sender_id`;

  function withReadReceipts(message) {
    if (!message) return message;

    const readers = sql(`SELECT u.login
      FROM members m
      JOIN users u ON u.id = m.user_id
      JOIN chat_reads cr ON cr.chat_id = m.chat_id AND cr.user_id = m.user_id
      WHERE m.chat_id = ? AND (? IS NULL OR m.user_id != ?)
        AND cr.last_read_message_id >= ?
      ORDER BY u.login`).all(
        message.chatId, message.senderId, message.senderId, message.id
      ).map(row => row.login);

    const total = sql(`SELECT COUNT(*) AS count FROM members
      WHERE chat_id = ? AND (? IS NULL OR user_id != ?)`)
      .get(message.chatId, message.senderId, message.senderId).count;

    return {
      ...message,
      readBy: { count: readers.length, total, readers }
    };
  }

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
      const user = sql("SELECT login FROM users WHERE id = ?").get(userId);
      sendToUsers(memberIds(chatId), {
        type: "read",
        chatId,
        login: user.login,
        lastReadMessageId: next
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
      return { login: me.login, createdAt: me.created_at,
        groups: sql("SELECT COUNT(*) AS n FROM members m JOIN chats c ON c.id = m.chat_id WHERE m.user_id = ? AND c.type = 'group'").get(me.id).n };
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
      const rows = sql(`SELECT c.id,
        (SELECT COUNT(*) FROM messages msg WHERE msg.chat_id = c.id AND msg.sender_id != ?
          AND msg.id > COALESCE((SELECT last_read_message_id FROM chat_reads
            WHERE chat_id = c.id AND user_id = ?), 0)) AS unread,
        COALESCE((SELECT MAX(created_at) FROM messages WHERE chat_id = c.id), 0) AS lastMessageAt,
        COALESCE((SELECT text FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1), '') AS lastMessage
        FROM chats c JOIN members m ON m.chat_id = c.id
        WHERE m.user_id = ? AND c.type = 'dm'`).all(me.id, me.id, me.id);
      return { dialogs: rows.map(row => ({
        ...describe(me, { id: row.id, type: "dm" }),
        unread: row.unread, lastMessageAt: row.lastMessageAt, lastMessage: row.lastMessage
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
      return { groups: sql(`SELECT c.id, c.name,
        (SELECT COUNT(*) FROM members x WHERE x.chat_id = c.id) AS count,
        (SELECT COUNT(*) FROM messages msg WHERE msg.chat_id = c.id AND msg.sender_id != ?
          AND msg.id > COALESCE((SELECT last_read_message_id FROM chat_reads
            WHERE chat_id = c.id AND user_id = ?), 0)) AS unread,
        COALESCE((SELECT MAX(created_at) FROM messages WHERE chat_id = c.id), 0) AS lastMessageAt,
        COALESCE((SELECT text FROM messages WHERE chat_id = c.id ORDER BY id DESC LIMIT 1), '') AS lastMessage
        FROM chats c JOIN members m ON m.chat_id = c.id
        WHERE m.user_id = ? AND c.type = 'group' ORDER BY c.name_key`).all(me.id, me.id, me.id) };
    },

    createGroup(ws, me, data) {
      const name = String(data.name ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").replace(/\s+/g, " ").trim();
      if (name.length < 1 || name.length > 32) throw new Fail("Название группы: от 1 до 32 символов.");
      const key = name.toLowerCase();
      if (sql("SELECT 1 FROM chats WHERE name_key = ?").get(key)) throw new Fail("Такое название уже занято.");
      const id = Number(sql("INSERT INTO chats (type, name, name_key) VALUES ('group', ?, ?)").run(name, key).lastInsertRowid);
      sql("INSERT INTO members (chat_id, user_id) VALUES (?, ?)").run(id, me.id);
      sql("INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, 0)").run(id, me.id);
      return { chat: { id, type: "group", name }, messages: [], more: false };
    },

    openGroup(ws, me, data) {
      const key = String(data.name ?? "").replace(/\s+/g, " ").trim().toLowerCase();
      const chat = sql(`SELECT c.id, c.type, c.name FROM chats c JOIN members m ON m.chat_id = c.id
                        WHERE c.name_key = ? AND m.user_id = ?`).get(key, me.id);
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
      return {
        chat: { id: invite.chat_id, type: "group", name: invite.group_name },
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
      const user = findUser(data.login);
      if (memberIds(chat.id).includes(user.id)) throw new Fail(user.login + " уже в группе.");
      sql("INSERT INTO members (chat_id, user_id) VALUES (?, ?)").run(chat.id, user.id);
      const last = sql("SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_id = ?").get(chat.id).id;
      sql("INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, ?)")
        .run(chat.id, user.id, last);
      sendToUsers([user.id], { type: "invited", chat: describe(me, chat), by: me.login });
      sendToUsers(memberIds(chat.id).filter(id => id !== user.id), { type: "group_event", chatId: chat.id, chat: chat.name, text: me.login + " пригласил " + user.login }, ws);
      return { login: user.login };
    },

    members(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      const online = onlineIds();
      const rows = sql("SELECT u.id, u.login, u.last_seen FROM members m JOIN users u ON u.id = m.user_id WHERE m.chat_id = ? ORDER BY u.login").all(chat.id);
      return { name: chat.name, members: rows.map(u => ({
        login: u.login,
        online: online.has(u.id),
        lastSeen: u.last_seen ?? null
      })) };
    },

    leave(ws, me, data) {
      const chat = myGroup(me, data.chatId);
      sql("DELETE FROM members WHERE chat_id = ? AND user_id = ?").run(chat.id, me.id);
      const rest = memberIds(chat.id);
      if (!rest.length) sql("DELETE FROM chats WHERE id = ?").run(chat.id);
      sendToUsers(rest, { type: "group_event", chatId: chat.id, chat: chat.name, text: me.login + " покинул группу" });
      sendToUsers([me.id], { type: "left", chatId: chat.id, chat: chat.name }, ws); // другие вкладки
      return { name: chat.name, deleted: !rest.length };
    },

    deleteDm(ws, me, data) {
      const chat = myChat(me, data.chatId);
      if (chat.type !== "dm") throw new Fail("Удалять этим способом можно только личные диалоги.");

      const participants = memberIds(chat.id);
      if (participants.length !== 2) throw new Fail("Некорректный состав личного диалога.");

      sql("DELETE FROM chats WHERE id = ?").run(chat.id);
      sendToUsers(participants, { type: "chat_deleted", chatId: chat.id });

      return { deleted: true, chatId: chat.id };
    },

    send(ws, me, data) {
      const chat = myChat(me, data.chatId);
      const text = typeof data.text === "string" ? data.text.trim() : "";
      if (!text) throw new Fail("Пустое сообщение.");
      if (text.length > TEXT_MAX) throw new Fail("Сообщение длиннее " + TEXT_MAX + " символов.");
      ws.sent = (ws.sent || []).filter(t => Date.now() - t < 5000);
      if (ws.sent.length >= 10) throw new Fail("Слишком часто. Подожди пару секунд.");
      ws.sent.push(Date.now());
      const id = sql("INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, ?, ?, ?)").run(chat.id, me.id, text, Date.now()).lastInsertRowid;
      const message = withReadReceipts(sql(MESSAGE + " WHERE m.id = ?").get(id));
      for (const userId of memberIds(chat.id)) {
        // для диалога у каждой стороны своё название — имя собеседника
        sendToUsers([userId], { type: "message", message, chat: describe({ id: userId }, chat) }, ws);
      }
      return { message };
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

    async passwd(ws, me, data) {
      if (!validPassword(data.next)) throw new Fail("Новый пароль: от " + PASSWORD_MIN + " до 128 символов.");
      await confirmPassword(ws, me, data.password);
      const hash = await hashPassword(data.next);
      if (!sessionUser(ws)) throw new Fail("Сеанс завершён.", "auth");
      sql("UPDATE users SET password = ? WHERE id = ?").run(hash, me.id);
      sql("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?").run(me.id, ws.session);
      for (const client of wss.clients) {
        if (client !== ws && client.session && !sessionUser(client)) { client.session = null; push(client, { type: "kicked" }); }
      }
      return {};
    }
  };

  async function confirmPassword(ws, me, password) {
    const forgive = attempt(ws, me.login);
    if (typeof password !== "string" || password.length > 128 || !await checkPassword(password, me.password)) throw new Fail("Неверный текущий пароль.");
    forgive();
    if (!sessionUser(ws)) throw new Fail("Сеанс завершён.", "auth"); // пока считали, сеанс могли отозвать
  }

  async function handle(ws, data) {
    if (data.type === "register" && ws.origin === "https://xm.avorerxml.ru") {
      const login = cleanLogin(data.login);
      const password = typeof data.password === "string" ? data.password : "";

      if (!LOGIN_RE.test(login)) {
        throw new Fail("Логин: 3–24 символа, латиница, цифры, точка, _ или -.");
      }
      if (!validPassword(password)) {
        throw new Fail("Пароль должен содержать от " + PASSWORD_MIN + " до 128 символов.");
      }

      // Учитываем регистрацию в общем лимите запросов с одного IP.
      // Успешную регистрацию из лимита не исключаем.
      attempt(ws, login);

      if (sql("SELECT 1 FROM users WHERE login = ?").get(login)) {
        throw new Fail("Этот логин уже занят.");
      }

      const hash = await hashPassword(password);
      let result;
      try {
        result = sql("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)")
          .run(login, hash, Date.now());
      } catch (error) {
        if (String(error.message).indexOf("UNIQUE constraint failed") >= 0) {
          throw new Fail("Этот логин уже занят.");
        }
        throw error;
      }

      return { login, token: openSession(ws, Number(result.lastInsertRowid)) };
    }

    if (data.type === "login") {
      const login = cleanLogin(data.login), password = typeof data.password === "string" ? data.password : "";
      if (login.length > 24 || password.length > 128) throw new Fail("Неверный логин или пароль.");
      const forgive = attempt(ws, login);
      const user = sql("SELECT id, login, password FROM users WHERE login = ?").get(login);
      const ok = await checkPassword(password, user ? user.password : await dummyHash);
      if (!user || !ok) throw new Fail("Неверный логин или пароль.");
      // пока проверяли пароль, его могли сменить или удалить пользователя
      if (!sql("SELECT 1 FROM users WHERE id = ? AND password = ?").get(user.id, user.password)) throw new Fail("Неверный логин или пароль.");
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
      let data;
      try { data = JSON.parse(raw); } catch (e) { return ws.close(1008); }
      if (!data || typeof data !== "object" || ++waiting > 20) return ws.close(1008);
      queue = queue.then(async () => { // запросы одного соединения выполняются по очереди
        try {
          const result = await handle(ws, data);
          push(ws, { ...result, type: "reply", rid: data.rid, ok: true });
        } catch (error) {
          if (!(error instanceof Fail)) console.error(error);
          push(ws, { type: "reply", rid: data.rid, ok: false, code: error instanceof Fail ? error.code : "error",
            error: error instanceof Fail ? error.message : "Ошибка на сервере." });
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
      ws.alive = false;
      ws.ping();
    }
  }, 30000);

  function close() {
    clearInterval(heartbeat);
    for (const ws of wss.clients) ws.terminate();
    return new Promise(done => server.close(done));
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
