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

    INSERT OR IGNORE INTO chat_reads (chat_id, user_id, last_read_message_id)
    SELECT m.chat_id, m.user_id,
      COALESCE((SELECT MAX(msg.id) FROM messages msg WHERE msg.chat_id = m.chat_id), 0)
    FROM members m;
  `);
  return db;
}

module.exports = { openDb, hashPassword, checkPassword, cleanLogin, validPassword, LOGIN_RE, PASSWORD_MIN, PASSWORD_MAX };
