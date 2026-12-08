// HTTP-хранилище аватарок. Файлы лежат вне репозитория, ключи генерирует сервер.
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const AVATAR_MAX_BYTES = 5 * 1024 * 1024;
class MediaError extends Error {
  constructor(message, status = 400, code = "media_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function imageInfo(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > AVATAR_MAX_BYTES) {
    throw new MediaError("Размер изображения должен быть от 1 байта до 5 МБ.", 413, "invalid_size");
  }

  // PNG: проверяем сигнатуру и IHDR, а не доверяем Content-Type клиента.
  if (buffer.length >= 24 &&
      buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      buffer.toString("ascii", 12, 16) === "IHDR") {
    const width = buffer.readUInt32BE(16), height = buffer.readUInt32BE(20);
    if (!width || !height || width > 12000 || height > 12000 || width * height > 40000000) {
      throw new MediaError("Некорректные размеры изображения.", 400, "invalid_image");
    }
    return { mimeType: "image/png", extension: ".png", width, height };
  }

  // JPEG: ищем валидный SOF-маркер с размерами кадра.
  if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 0xff) break;
      while (offset < buffer.length && buffer[offset] === 0xff) offset++;
      const marker = buffer[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buffer.length) break;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        if (length < 7) break;
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (!width || !height || width > 12000 || height > 12000 || width * height > 40000000) break;
        return { mimeType: "image/jpeg", extension: ".jpg", width, height };
      }
      offset += length;
    }
    throw new MediaError("Повреждённое или неподдерживаемое JPEG-изображение.", 400, "invalid_image");
  }

  // WebP: контейнер RIFF/WEBP и размеры для основных VP8-представлений.
  if (buffer.length >= 30 && buffer.toString("ascii", 0, 4) === "RIFF" &&
      buffer.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buffer.toString("ascii", 12, 16);
    let width = 0, height = 0;
    if (chunk === "VP8X") {
      width = 1 + buffer.readUIntLE(24, 3);
      height = 1 + buffer.readUIntLE(27, 3);
    } else if (chunk === "VP8 " && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      width = buffer.readUInt16LE(26) & 0x3fff;
      height = buffer.readUInt16LE(28) & 0x3fff;
    } else if (chunk === "VP8L" && buffer[20] === 0x2f) {
      width = 1 + (((buffer[22] & 0x3f) << 8) | buffer[21]);
      height = 1 + (((buffer[24] & 0x0f) << 10) | (buffer[23] << 2) | ((buffer[22] & 0xc0) >> 6));
    }
    if (width && height && width <= 12000 && height <= 12000 && width * height <= 40000000) {
      return { mimeType: "image/webp", extension: ".webp", width, height };
    }
    throw new MediaError("Повреждённое или неподдерживаемое WebP-изображение.", 400, "invalid_image");
  }

  throw new MediaError("Поддерживаются только изображения JPEG, PNG и WebP.", 415, "unsupported_format");
}

function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers
  });
  res.end(JSON.stringify(data));
}

function createMediaHandler({ db, mediaDir = process.env.XM_MEDIA_DIR || "", resolveSession, allowedOrigins = [], onGroupAvatarChanged = () => {}, isInviteValid = () => false }) {
  const sql = query => db.prepare(query);

  return async function handleMedia(req, res, url) {
    const pathname = url.pathname;
    const isGroupAvatarRoute = /^\/media\/group-avatar\/\d+$/.test(pathname);
    const isAvatarRoute = pathname === "/media/avatar" || /^\/media\/avatar\/\d+$/.test(pathname);
    if (!isAvatarRoute && !isGroupAvatarRoute) return false;

    const origin = req.headers.origin || "";
    const cors = {};
    if (origin && allowedOrigins.includes(origin)) {
      cors["Access-Control-Allow-Origin"] = origin;
      cors["Access-Control-Allow-Methods"] = "GET, POST, DELETE, OPTIONS";
      cors["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
      cors["Access-Control-Max-Age"] = "600";
      cors.Vary = "Origin";
    } else if (origin) {
      sendJson(res, 403, { ok: false, code: "origin_forbidden", error: "Источник запроса запрещён." });
      return true;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      res.end();
      return true;
    }

    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "");
    const user = match ? resolveSession(match[1]) : null;
    if (!user) {
      sendJson(res, 401, { ok: false, code: "auth", error: "Нужно войти." }, cors);
      return true;
    }

    if (!mediaDir) {
      sendJson(res, 503, { ok: false, code: "media_storage_unavailable", error: "Хранилище медиафайлов не настроено." }, cors);
      return true;
    }

    try {
      const groupAvatarMatch = /^\/media\/group-avatar\/(\d+)$/.exec(pathname);
      if (groupAvatarMatch) {
        const chatId = Number(groupAvatarMatch[1]);
        const chat = sql("SELECT id FROM chats WHERE id = ? AND type = 'group' AND NOT EXISTS (SELECT 1 FROM system_chats WHERE chat_id = chats.id)").get(chatId);
        const member = chat && sql("SELECT 1 FROM members WHERE chat_id = ? AND user_id = ?").get(chatId, user.id);
        // тот, кому дали действующую ссылку-приглашение, может посмотреть аватарку группы до вступления (только чтение)
        const byInvite = chat && !member && (req.method === "GET" || req.method === "HEAD") && isInviteValid(url.searchParams.get("invite"), chatId);
        if (!chat || (!member && !byInvite)) {
          sendJson(res, 404, { ok: false, code: "not_found", error: "Аватарка группы не найдена." }, cors); return true;
        }
        const role = sql("SELECT role FROM group_roles WHERE chat_id = ? AND user_id = ?").get(chatId, user.id)?.role || "member";
        if (req.method === "POST") {
          if (role !== "owner" && role !== "admin") {
            sendJson(res, 403, { ok: false, code: "forbidden", error: "Менять аватарку группы могут только владелец и администраторы." }, cors); return true;
          }
          const declaredLength = Number(req.headers["content-length"] || 0);
          if (declaredLength > AVATAR_MAX_BYTES) {
            sendJson(res, 413, { ok: false, code: "invalid_size", error: "Максимальный размер аватарки — 5 МБ." }, cors); req.resume(); return true;
          }
          const chunks = []; let total = 0;
          for await (const chunk of req) {
            total += chunk.length;
            if (total > AVATAR_MAX_BYTES) {
              sendJson(res, 413, { ok: false, code: "invalid_size", error: "Максимальный размер аватарки — 5 МБ." }, cors); return true;
            }
            chunks.push(chunk);
          }
          const buffer = Buffer.concat(chunks), info = imageInfo(buffer);
          const storageKey = crypto.randomBytes(32).toString("hex") + info.extension;
          const directory = path.resolve(mediaDir, "group-avatars");
          const filePath = path.join(directory, storageKey), now = Date.now();
          await fs.mkdir(directory, { recursive: true, mode: 0o700 });
          await fs.writeFile(filePath, buffer, { flag: "wx", mode: 0o600 });
          let previousFile = null, mediaId;
          try {
            db.exec("BEGIN IMMEDIATE");
            previousFile = sql("SELECT f.id, f.storage_key FROM group_avatars a JOIN media_files f ON f.id=a.media_id WHERE a.chat_id=?").get(chatId) || null;
            const inserted = sql(`INSERT INTO media_files
              (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, width, height, status, created_at, updated_at)
              VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?, 'ready', ?, ?)`)
              .run(user.id, "group-avatars/" + storageKey, "group-avatar" + info.extension,
                info.mimeType, buffer.length, crypto.createHash("sha256").update(buffer).digest("hex"),
                info.width, info.height, now, now);
            mediaId = Number(inserted.lastInsertRowid);
            sql(`INSERT INTO group_avatars (chat_id, media_id, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(chat_id) DO UPDATE SET media_id=excluded.media_id, updated_at=excluded.updated_at`)
              .run(chatId, mediaId, now);
            if (previousFile && !sql("SELECT 1 FROM message_attachments WHERE media_id=? UNION SELECT 1 FROM user_avatars WHERE media_id=?").get(previousFile.id, previousFile.id)) {
              sql("DELETE FROM media_files WHERE id=?").run(previousFile.id);
            } else previousFile = null;
            db.exec("COMMIT");
          } catch (error) { db.exec("ROLLBACK"); await fs.unlink(filePath).catch(() => {}); throw error; }
          if (previousFile) {
            const oldPath = path.resolve(mediaDir, previousFile.storage_key), root = path.resolve(mediaDir) + path.sep;
            if (oldPath.startsWith(root)) await fs.unlink(oldPath).catch(() => {});
          }
          onGroupAvatarChanged(chatId);
          sendJson(res, 201, { ok: true, chatId, mediaId, url: "/media/group-avatar/" + chatId + "?v=" + mediaId,
            mimeType: info.mimeType, sizeBytes: buffer.length }, cors); return true;
        }
        if (req.method === "DELETE") {
          if (role !== "owner" && role !== "admin") {
            sendJson(res, 403, { ok: false, code: "forbidden", error: "Удалять аватарку группы могут только владелец и администраторы." }, cors); return true;
          }
          let previousFile = null;
          db.exec("BEGIN IMMEDIATE");
          try {
            previousFile = sql("SELECT f.id, f.storage_key FROM group_avatars a JOIN media_files f ON f.id=a.media_id WHERE a.chat_id=?").get(chatId) || null;
            sql("DELETE FROM group_avatars WHERE chat_id=?").run(chatId);
            if (previousFile && !sql("SELECT 1 FROM message_attachments WHERE media_id=? UNION SELECT 1 FROM user_avatars WHERE media_id=?").get(previousFile.id, previousFile.id)) {
              sql("DELETE FROM media_files WHERE id=?").run(previousFile.id);
            } else previousFile = null;
            db.exec("COMMIT");
          } catch (error) { db.exec("ROLLBACK"); throw error; }
          if (previousFile) {
            const oldPath = path.resolve(mediaDir, previousFile.storage_key), root = path.resolve(mediaDir) + path.sep;
            if (oldPath.startsWith(root)) await fs.unlink(oldPath).catch(() => {});
          }
          onGroupAvatarChanged(chatId);
          sendJson(res, 200, { ok: true, deleted: true, chatId }, cors); return true;
        }
        if (req.method === "GET" || req.method === "HEAD") {
          const avatar = sql("SELECT f.storage_key, f.mime_type, f.size_bytes, f.sha256 FROM group_avatars a JOIN media_files f ON f.id=a.media_id WHERE a.chat_id=? AND f.status='ready'").get(chatId);
          if (!avatar) { sendJson(res, 404, { ok: false, code: "not_found", error: "Аватарка группы не найдена." }, cors); return true; }
          const filePath = path.resolve(mediaDir, avatar.storage_key), root = path.resolve(mediaDir) + path.sep;
          if (!filePath.startsWith(root)) { sendJson(res, 404, { ok: false, code: "not_found", error: "Аватарка группы не найдена." }, cors); return true; }
          const buffer = await fs.readFile(filePath);
          res.writeHead(200, { "Content-Type": avatar.mime_type, "Content-Length": buffer.length,
            "Cache-Control": "private, max-age=60", ETag: '"' + avatar.sha256 + '"',
            "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox", ...cors });
          res.end(req.method === "HEAD" ? undefined : buffer); return true;
        }
        sendJson(res, 405, { ok: false, code: "method_not_allowed", error: "Метод не поддерживается." },
          { ...cors, Allow: "GET, HEAD, POST, DELETE, OPTIONS" }); return true;
      }

      if (pathname === "/media/avatar" && req.method === "POST") {
        const declaredLength = Number(req.headers["content-length"] || 0);
        if (declaredLength > AVATAR_MAX_BYTES) {
          sendJson(res, 413, { ok: false, code: "invalid_size", error: "Максимальный размер аватарки — 5 МБ." }, cors);
          req.resume();
          return true;
        }

        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > AVATAR_MAX_BYTES) {
            sendJson(res, 413, { ok: false, code: "invalid_size", error: "Максимальный размер аватарки — 5 МБ." }, cors);
            return true;
          }
          chunks.push(chunk);
        }
        const buffer = Buffer.concat(chunks);
        const info = imageInfo(buffer);
        const storageKey = crypto.randomBytes(32).toString("hex") + info.extension;
        const directory = path.resolve(mediaDir, "avatars");
        const filePath = path.join(directory, storageKey);
        const now = Date.now();

        await fs.mkdir(directory, { recursive: true, mode: 0o700 });
        await fs.writeFile(filePath, buffer, { flag: "wx", mode: 0o600 });

        let mediaId;
        let previousFile = null;
        try {
          db.exec("BEGIN IMMEDIATE");
          previousFile = sql(`SELECT f.id, f.storage_key FROM user_avatars a
            JOIN media_files f ON f.id = a.media_id WHERE a.user_id = ?`).get(user.id) || null;
          const inserted = sql(`INSERT INTO media_files
            (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, width, height, status, created_at, updated_at)
            VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?, 'ready', ?, ?)`)
            .run(
              user.id, "avatars/" + storageKey, "avatar" + info.extension,
              info.mimeType, buffer.length, crypto.createHash("sha256").update(buffer).digest("hex"),
              info.width, info.height, now, now
            );
          mediaId = Number(inserted.lastInsertRowid);
          sql(`INSERT INTO user_avatars (user_id, media_id, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET media_id = excluded.media_id, updated_at = excluded.updated_at`)
            .run(user.id, mediaId, now);
          // Старую аватарку удаляем только если она ещё не используется вложениями.
          if (previousFile && !sql("SELECT 1 FROM message_attachments WHERE media_id = ?").get(previousFile.id)) {
            sql("DELETE FROM media_files WHERE id = ?").run(previousFile.id);
          } else {
            previousFile = null;
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          await fs.unlink(filePath).catch(() => {});
          throw error;
        }

        if (previousFile) {
          const oldPath = path.resolve(mediaDir, previousFile.storage_key);
          const root = path.resolve(mediaDir) + path.sep;
          if (oldPath.startsWith(root)) await fs.unlink(oldPath).catch(() => {});
        }

        sendJson(res, 201, {
          ok: true, mediaId, userId: user.id,
          url: "/media/avatar/" + user.id,
          mimeType: info.mimeType, sizeBytes: buffer.length,
          width: info.width, height: info.height
        }, cors);
        return true;
      }

      if (pathname === "/media/avatar" && req.method === "DELETE") {
        let previousFile = null;
        db.exec("BEGIN IMMEDIATE");
        try {
          previousFile = sql(`SELECT f.id, f.storage_key FROM user_avatars a
            JOIN media_files f ON f.id = a.media_id WHERE a.user_id = ?`).get(user.id) || null;
          sql("DELETE FROM user_avatars WHERE user_id = ?").run(user.id);
          if (previousFile && !sql("SELECT 1 FROM message_attachments WHERE media_id = ?").get(previousFile.id)) {
            sql("DELETE FROM media_files WHERE id = ?").run(previousFile.id);
          } else {
            previousFile = null;
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
        if (previousFile) {
          const oldPath = path.resolve(mediaDir, previousFile.storage_key);
          const root = path.resolve(mediaDir) + path.sep;
          if (oldPath.startsWith(root)) await fs.unlink(oldPath).catch(() => {});
        }
        sendJson(res, 200, { ok: true, deleted: true }, cors);
        return true;
      }

      const avatarMatch = /^\/media\/avatar\/(\d+)$/.exec(pathname);
      if ((avatarMatch || pathname === "/media/avatar") &&
          (req.method === "GET" || req.method === "HEAD")) {
        let targetId = avatarMatch ? Number(avatarMatch[1]) : 0;
        if (!avatarMatch) {
          const login = String(url.searchParams.get("login") || "").trim().toLowerCase();
          if (/^[a-z0-9_.-]{3,24}$/.test(login)) {
            targetId = sql("SELECT id FROM users WHERE login = ?").get(login)?.id || 0;
          }
        }
        if (!Number.isSafeInteger(targetId) || targetId < 1) {
          sendJson(res, 404, { ok: false, code: "not_found", error: "Аватарка не найдена." }, cors);
          return true;
        }
        const avatar = sql(`SELECT f.storage_key, f.mime_type, f.size_bytes, f.sha256
          FROM user_avatars a JOIN media_files f ON f.id = a.media_id
          WHERE a.user_id = ? AND f.status = 'ready'`).get(targetId);
        if (!avatar) {
          sendJson(res, 404, { ok: false, code: "not_found", error: "Аватарка не найдена." }, cors);
          return true;
        }
        const filePath = path.resolve(mediaDir, avatar.storage_key);
        const root = path.resolve(mediaDir) + path.sep;
        if (!filePath.startsWith(root)) {
          sendJson(res, 404, { ok: false, code: "not_found", error: "Аватарка не найдена." }, cors);
          return true;
        }
        const data = await fs.readFile(filePath);
        const etag = '"' + avatar.sha256 + '"';
        res.writeHead(200, {
          "Content-Type": avatar.mime_type,
          "Content-Length": data.length,
          "Cache-Control": "private, max-age=60",
          "ETag": etag,
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          ...cors
        });
        res.end(req.method === "HEAD" ? undefined : data);
        return true;
      }

      sendJson(res, 405, { ok: false, code: "method_not_allowed", error: "Метод не поддерживается." }, {
        ...cors, Allow: pathname === "/media/avatar" ? "GET, HEAD, POST, DELETE, OPTIONS" : "GET, HEAD, OPTIONS"
      });
      return true;
    } catch (error) {
      if (error instanceof MediaError) {
        sendJson(res, error.status, { ok: false, code: error.code, error: error.message }, cors);
      } else {
        console.error("Ошибка хранилища медиа:", error);
        sendJson(res, 500, { ok: false, code: "media_storage_error", error: "Не удалось обработать файл." }, cors);
      }
      return true;
    }
  };
}

module.exports = { AVATAR_MAX_BYTES, MediaError, imageInfo, createMediaHandler };
