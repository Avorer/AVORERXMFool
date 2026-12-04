// База SQLite (встроена в Node.js) и всё, что связано с паролями.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { promisify } = require("node:util");
const { DatabaseSync } = require("node:sqlite");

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

function ensureUserSystemChats(db, userId) {
  const infoRow = db.prepare(`SELECT c.id FROM chats c
    JOIN system_chats sc ON sc.chat_id = c.id WHERE sc.kind = 'info'`).get();
  let infoChatId = infoRow?.id;
  if (!infoChatId) {
    infoChatId = Number(db.prepare(
      "INSERT INTO chats (type, name, name_key) VALUES ('group', 'Инфо канал', '__system_info_channel__')"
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

  return { infoChatId, favoritesChatId };
}

function ensureSystemChats(db) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const users = db.prepare("SELECT id FROM users ORDER BY id").all();
    for (const user of users) ensureUserSystemChats(db, user.id);
    if (!db.prepare("SELECT 1 FROM system_chats WHERE kind = 'info'").get()) {
      const id = Number(db.prepare(
        "INSERT INTO chats (type, name, name_key) VALUES ('group', 'Инфо канал', '__system_info_channel__')"
      ).run().lastInsertRowid);
      db.prepare("INSERT INTO system_chats (chat_id, kind, owner_id) VALUES (?, 'info', NULL)").run(id);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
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
      created_at INTEGER NOT NULL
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

    INSERT OR IGNORE INTO chat_reads (chat_id, user_id, last_read_message_id)
    SELECT m.chat_id, m.user_id,
      COALESCE((SELECT MAX(msg.id) FROM messages msg WHERE msg.chat_id = m.chat_id), 0)
    FROM members m;
  `);

  const messageColumns = db.prepare("PRAGMA table_info(messages)").all();
  if (!messageColumns.some(column => column.name === "forwarded_from_login")) {
    db.exec("ALTER TABLE messages ADD COLUMN forwarded_from_login TEXT");
  }
  if (!messageColumns.some(column => column.name === "forwarded_from_chat_name")) {
    db.exec("ALTER TABLE messages ADD COLUMN forwarded_from_chat_name TEXT");
  }

  const userColumns = db.prepare("PRAGMA table_info(users)").all();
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

  ensureSystemChats(db);
  return db;
}

module.exports = {
  openDb, ensureSystemChats, ensureUserSystemChats,
  hashPassword, checkPassword, cleanLogin, validPassword,
  LOGIN_RE, PASSWORD_MIN, PASSWORD_MAX
};
