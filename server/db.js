// База SQLite (встроена в Node.js) и всё, что связано с паролями.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");
const { installStickerSchema } = require("./stickers");

const scrypt = promisify(crypto.scrypt);
const LOGIN_RE = /^[a-z0-9_.-]{3,24}$/;
const PASSWORD_MIN = 8, PASSWORD_MAX = 128;

const cleanLogin = value => String(value ?? "").trim().toLowerCase();
const validPassword = p => typeof p === "string" && p.length >= PASSWORD_MIN && p.length <= PASSWORD_MAX;

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return salt.toString("hex") + ":" + key.toString("hex");
}

async function checkPassword(password, stored) {
  const [salt, hex] = stored.split(":");
  const expected = Buffer.from(hex, "hex");
  const key = await scrypt(password, Buffer.from(salt, "hex"), expected.length);
  return crypto.timingSafeEqual(key, expected);
}

function ensureAiChat(db, userId) {
  const account = db.prepare("SELECT account_type FROM users WHERE id = ?").get(userId);
  if (!account || account.account_type === "ai") return null;
  const bot = db.prepare("SELECT id FROM users WHERE login = 'axmlai' AND account_type = 'ai'").get();
  if (!bot) return null;

  const key = Math.min(userId, bot.id) + ":" + Math.max(userId, bot.id);
  let chat = db.prepare("SELECT id FROM chats WHERE dm_key = ?").get(key);
  let chatId = chat?.id;
  if (!chatId) {
    chatId = Number(db.prepare("INSERT INTO chats (type, dm_key) VALUES ('dm', ?)").run(key).lastInsertRowid);
  }

  const addMember = db.prepare("INSERT OR IGNORE INTO members (chat_id, user_id) VALUES (?, ?)");
  addMember.run(chatId, userId);
  addMember.run(chatId, bot.id);
  const addRead = db.prepare("INSERT OR IGNORE INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, 0)");
  addRead.run(chatId, userId);
  addRead.run(chatId, bot.id);
  return chatId;
}

function ensureUserSystemChats(db, userId) {
  const account = db.prepare("SELECT account_type FROM users WHERE id = ?").get(userId);
  if (account?.account_type === "ai") return null;
  const infoRow = db.prepare(`SELECT c.id FROM chats c
    JOIN system_chats sc ON sc.chat_id = c.id WHERE sc.kind = 'info'`).get();
  let infoChatId = infoRow?.id;
  if (!infoChatId) {
    infoChatId = Number(db.prepare(
      "INSERT INTO chats (type, name) VALUES ('group', 'Информационный канал')"
    ).run().lastInsertRowid);
    db.prepare("INSERT INTO system_chats (chat_id, kind, owner_id) VALUES (?, 'info', NULL)")
      .run(infoChatId);
  }

  let favorites = db.prepare(
    "SELECT chat_id AS id FROM system_chats WHERE kind = 'favorites' AND owner_id = ?"
  ).get(userId);
  let favoritesChatId = favorites?.id;
  if (!favoritesChatId) {
    favoritesChatId = Number(db.prepare("INSERT INTO chats (type) VALUES ('dm')").run().lastInsertRowid);
    db.prepare("INSERT INTO system_chats (chat_id, kind, owner_id) VALUES (?, 'favorites', ?)")
      .run(favoritesChatId, userId);
  }

  const addMember = db.prepare("INSERT OR IGNORE INTO members (chat_id, user_id) VALUES (?, ?)");
  addMember.run(infoChatId, userId);
  addMember.run(favoritesChatId, userId);

  const infoLast = db.prepare(
    "SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE chat_id = ?"
  ).get(infoChatId).id;
  db.prepare("INSERT OR IGNORE INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, ?)")
    .run(infoChatId, userId, infoLast);
  db.prepare("INSERT OR IGNORE INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, 0)")
    .run(favoritesChatId, userId);

  const aiChatId = ensureAiChat(db, userId);

  return { infoChatId, favoritesChatId, aiChatId };
}

function ensureSystemChats(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const users = db.prepare("SELECT id FROM users WHERE account_type != 'ai' ORDER BY id").all();
    for (const user of users) ensureUserSystemChats(db, user.id);
    if (!db.prepare("SELECT 1 FROM system_chats WHERE kind = 'info'").get()) {
      const id = Number(db.prepare(
        "INSERT INTO chats (type, name) VALUES ('group', 'Информационный канал')"
      ).run().lastInsertRowid);
      db.prepare("INSERT INTO system_chats (chat_id, kind, owner_id) VALUES (?, 'info', NULL)").run(id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function migrateMediaFilesForFiles(db) {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'media_files'").get();
  if (!row || row.sql.includes("'file'")) return;
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'media_files'").get();
  const columns = "id, owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, width, height, duration_ms, status, created_at, updated_at, deleted_at";
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN");
    db.exec(`
      CREATE TABLE media_files_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        storage_key TEXT NOT NULL UNIQUE,
        original_name TEXT,
        media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video', 'file')),
        mime_type TEXT NOT NULL CHECK (
          (media_type = 'image' AND mime_type LIKE 'image/%') OR
          (media_type = 'video' AND mime_type LIKE 'video/%') OR
          (media_type = 'file' AND length(mime_type) > 0)
        ),
        size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
        sha256 TEXT CHECK (sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')),
        width INTEGER CHECK (width IS NULL OR width > 0),
        height INTEGER CHECK (height IS NULL OR height > 0),
        duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms > 0),
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'ready', 'failed', 'deleted')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at INTEGER
      );
      INSERT INTO media_files_new (${columns}) SELECT ${columns} FROM media_files;
      DROP TABLE media_files;
      ALTER TABLE media_files_new RENAME TO media_files;
      CREATE INDEX IF NOT EXISTS media_files_owner_created ON media_files(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS media_files_type_status ON media_files(media_type, status);
    `);
    // id вложений не должны использоваться повторно (AUTOINCREMENT): возвращаем прежний счётчик
    if (seq) {
      db.prepare("DELETE FROM sqlite_sequence WHERE name = 'media_files'").run();
      db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('media_files', ?)").run(seq.seq);
    }
    db.exec("COMMIT");
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch (_) {}
    throw error;
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function openDb(file = process.env.XM_DB || path.join(__dirname, "data", "avorerxm.db")) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      login TEXT NOT NULL UNIQUE,
      password TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      account_type TEXT NOT NULL DEFAULT 'user' CHECK (account_type IN ('user', 'ai'))
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK (type IN ('dm', 'group')),
      name TEXT,
      name_key TEXT UNIQUE,   -- название группы в нижнем регистре
      dm_key TEXT UNIQUE      -- пара id собеседников
    );
    CREATE TABLE IF NOT EXISTS members (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (chat_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS group_settings (
      chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      admins_only INTEGER NOT NULL DEFAULT 0 CHECK (admins_only IN (0, 1)),
      members_can_invite INTEGER NOT NULL DEFAULT 0 CHECK (members_can_invite IN (0, 1)),
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS group_roles (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'moderator')),
      created_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS group_roles_user ON group_roles(user_id, chat_id);

    CREATE TABLE IF NOT EXISTS system_chats (
      chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK (kind IN ('info', 'favorites')),
      owner_id INTEGER UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      CHECK (
        (kind = 'info' AND owner_id IS NULL) OR
        (kind = 'favorites' AND owner_id IS NOT NULL)
      )
    );
    CREATE UNIQUE INDEX IF NOT EXISTS system_info_chat_unique
      ON system_chats(kind) WHERE kind = 'info';
    CREATE UNIQUE INDEX IF NOT EXISTS system_favorites_owner_unique
      ON system_chats(owner_id) WHERE kind = 'favorites';
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      sender_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_chat ON messages (chat_id, id);

    CREATE TABLE IF NOT EXISTS chat_reads (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      last_read_message_id INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (chat_id, user_id)
    );

    -- когда пользователь дочитал чат до сообщения up_to_id: по этим событиям считается время просмотра каждого сообщения
    CREATE TABLE IF NOT EXISTS read_events (
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      up_to_id INTEGER NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS read_events_lookup ON read_events (chat_id, user_id, up_to_id);

    -- реакции на сообщения: у человека одна реакция на сообщение (повторный выбор того же смайла снимает её)
    CREATE TABLE IF NOT EXISTS message_reactions (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      emoji TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (message_id, user_id)
    );

    -- кто прослушал голосовое сообщение (кроме отправителя): по этой таблице у автора исчезает синяя точка
    CREATE TABLE IF NOT EXISTS voice_plays (
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      at INTEGER NOT NULL,
      PRIMARY KEY (message_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS group_invites (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      max_uses INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
      uses_count INTEGER NOT NULL DEFAULT 0 CHECK (uses_count >= 0),
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS group_invites_chat
      ON group_invites (chat_id, created_at);

    CREATE TABLE IF NOT EXISTS profile_links (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      token TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS push_subscriptions_user
      ON push_subscriptions (user_id);

    CREATE TABLE IF NOT EXISTS fcm_tokens (
      token TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      platform TEXT NOT NULL DEFAULT 'android' CHECK (platform IN ('android', 'ios')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS fcm_tokens_user
      ON fcm_tokens (user_id);

    CREATE TABLE IF NOT EXISTS notify_settings (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      enabled INTEGER NOT NULL DEFAULT 1,
      dm_enabled INTEGER NOT NULL DEFAULT 1,
      group_enabled INTEGER NOT NULL DEFAULT 1,
      show_name INTEGER NOT NULL DEFAULT 1,
      show_text INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS notify_exceptions (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK (mode IN ('on', 'off')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, chat_id)
    );

    -- Общий реестр медиафайлов. storage_key — только относительный случайный ключ,
    -- а не путь, полученный от клиента. Сами файлы хранятся вне репозитория.
    CREATE TABLE IF NOT EXISTS media_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      storage_key TEXT NOT NULL UNIQUE,
      original_name TEXT,
      media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video', 'file')),
      mime_type TEXT NOT NULL CHECK (
        (media_type = 'image' AND mime_type LIKE 'image/%') OR
        (media_type = 'video' AND mime_type LIKE 'video/%') OR
        (media_type = 'file' AND length(mime_type) > 0)
      ),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      sha256 TEXT CHECK (sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')),
      width INTEGER CHECK (width IS NULL OR width > 0),
      height INTEGER CHECK (height IS NULL OR height > 0),
      duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms > 0),
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'ready', 'failed', 'deleted')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS media_files_owner_created
      ON media_files(owner_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS media_files_type_status
      ON media_files(media_type, status);

    -- Производные версии: миниатюры, уменьшенные изображения и постеры видео.
    CREATE TABLE IF NOT EXISTS media_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE CASCADE,
      variant_name TEXT NOT NULL
        CHECK (variant_name IN ('thumbnail', 'small', 'medium', 'poster')),
      storage_key TEXT NOT NULL UNIQUE,
      mime_type TEXT NOT NULL CHECK (
        mime_type LIKE 'image/%'
      ),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      width INTEGER CHECK (width IS NULL OR width > 0),
      height INTEGER CHECK (height IS NULL OR height > 0),
      created_at INTEGER NOT NULL,
      UNIQUE(media_id, variant_name)
    );
    CREATE INDEX IF NOT EXISTS media_variants_media
      ON media_variants(media_id);

    -- Текущая аватарка пользователя. История замен не хранится в этой таблице.
    CREATE TABLE IF NOT EXISTS user_avatars (
      user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE RESTRICT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS user_avatars_media
      ON user_avatars(media_id);
    CREATE TABLE IF NOT EXISTS group_avatars (
      chat_id INTEGER PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE RESTRICT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS group_avatars_media ON group_avatars(media_id);

    -- Связь сообщений с вложениями заложена заранее; отправку медиа включим отдельно.
    CREATE TABLE IF NOT EXISTS message_attachments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      media_id INTEGER NOT NULL REFERENCES media_files(id) ON DELETE RESTRICT,
      position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0),
      created_at INTEGER NOT NULL,
      UNIQUE(message_id, position)
    );
    CREATE INDEX IF NOT EXISTS message_attachments_media
      ON message_attachments(media_id);

    INSERT OR IGNORE INTO chat_reads (chat_id, user_id, last_read_message_id)
    SELECT m.chat_id, m.user_id,
      COALESCE((SELECT MAX(msg.id) FROM messages msg WHERE msg.chat_id = m.chat_id), 0)
    FROM members m;
  `);

  db.exec(`
    INSERT OR IGNORE INTO group_settings (chat_id, admins_only, updated_at)
    SELECT c.id, 0, strftime('%s','now') * 1000 FROM chats c
    WHERE c.type = 'group'
      AND NOT EXISTS (SELECT 1 FROM system_chats sc WHERE sc.chat_id = c.id);
    INSERT OR IGNORE INTO group_roles (chat_id, user_id, role, created_at)
    SELECT m.chat_id, MIN(m.user_id), 'owner', strftime('%s','now') * 1000
    FROM members m JOIN chats c ON c.id = m.chat_id
    WHERE c.type = 'group'
      AND NOT EXISTS (SELECT 1 FROM system_chats sc WHERE sc.chat_id = c.id)
    GROUP BY m.chat_id;
  `);
  // у баз, созданных до настройки «обычные участники могут приглашать», столбца ещё нет; по умолчанию приглашать нельзя
  if (!db.prepare("PRAGMA table_info(group_settings)").all().some(column => column.name === "members_can_invite")) {
    db.exec("ALTER TABLE group_settings ADD COLUMN members_can_invite INTEGER NOT NULL DEFAULT 0");
  }
  const messageColumns = db.prepare("PRAGMA table_info(messages)").all();
  if (!messageColumns.some(column => column.name === "forwarded_from_login")) {
    db.exec("ALTER TABLE messages ADD COLUMN forwarded_from_login TEXT");
  }
  // ответ на сообщение: id исходного сообщения без внешнего ключа, чтобы после его удаления ответ показывал «Сообщение удалено»
  if (!messageColumns.some(column => column.name === "reply_to_id")) {
    db.exec("ALTER TABLE messages ADD COLUMN reply_to_id INTEGER");
  }
  if (!messageColumns.some(column => column.name === "forwarded_from_chat_name")) {
    db.exec("ALTER TABLE messages ADD COLUMN forwarded_from_chat_name TEXT");
  }

  // Файлы и документы: у старых баз в media_files разрешены только image и video; CHECK нельзя изменить, поэтому таблицу пересоздаём
  migrateMediaFilesForFiles(db);
  if (!db.prepare("PRAGMA table_info(fcm_tokens)").all().some(column => column.name === "silent")) {
    db.exec("ALTER TABLE fcm_tokens ADD COLUMN silent INTEGER NOT NULL DEFAULT 0");
  }
  const userColumns = db.prepare("PRAGMA table_info(users)").all();
  if (!userColumns.some(column => column.name === "account_type")) {
    db.exec("ALTER TABLE users ADD COLUMN account_type TEXT NOT NULL DEFAULT 'user'");
  }
  if (!userColumns.some(column => column.name === "last_seen")) {
    db.exec("ALTER TABLE users ADD COLUMN last_seen INTEGER");
  }
  if (!userColumns.some(column => column.name === "email")) {
    db.exec("ALTER TABLE users ADD COLUMN email TEXT");
  }
  if (!userColumns.some(column => column.name === "email_verified_at")) {
    db.exec("ALTER TABLE users ADD COLUMN email_verified_at INTEGER");
  }

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS users_verified_email_unique
      ON users(email COLLATE NOCASE)
      WHERE email IS NOT NULL AND email_verified_at IS NOT NULL;

    CREATE TABLE IF NOT EXISTS email_challenges (
      id TEXT PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      purpose TEXT NOT NULL CHECK (
        purpose IN ('registration', 'email_change', 'password_reset', 'password_change')
      ),
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      payload TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      send_count INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      resend_after INTEGER NOT NULL,
      last_sent_at INTEGER NOT NULL,
      used_at INTEGER
    );

    CREATE INDEX IF NOT EXISTS email_challenges_email_purpose
      ON email_challenges(email, purpose, created_at);

    CREATE INDEX IF NOT EXISTS email_challenges_expiry
      ON email_challenges(expires_at);
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_bridge_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS ai_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id INTEGER NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'done', 'failed')),
      created_at INTEGER NOT NULL,
      claimed_at INTEGER,
      lease_until INTEGER
    );
    CREATE INDEX IF NOT EXISTS ai_jobs_pending ON ai_jobs(status, created_at);
  `);

  installStickerSchema(db);
  ensureSystemChats(db);
  return db;
}

module.exports = {
  openDb, ensureSystemChats, ensureUserSystemChats,
  hashPassword, checkPassword, cleanLogin, validPassword,
  LOGIN_RE, PASSWORD_MIN, PASSWORD_MAX
};
