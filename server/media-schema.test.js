const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { openDb } = require("./db");

function tableNames(db) {
  return new Set(db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'"
  ).all().map(row => row.name));
}

function addUser(db, login) {
  return Number(db.prepare(
    "INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)"
  ).run(login, "test-password-hash", Date.now()).lastInsertRowid);
}

test("схема медиа создаёт все таблицы и индексы", t => {
  const db = openDb(":memory:");
  t.after(() => db.close());

  const tables = tableNames(db);
  for (const name of ["media_files", "media_variants", "user_avatars", "message_attachments"]) {
    assert.ok(tables.has(name), "Отсутствует таблица " + name);
  }

  const indexes = new Set(db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'index'"
  ).all().map(row => row.name));
  for (const name of [
    "media_files_owner_created",
    "media_files_type_status",
    "media_variants_media",
    "user_avatars_media",
    "message_attachments_media"
  ]) assert.ok(indexes.has(name), "Отсутствует индекс " + name);
});

test("медиафайл, варианты, аватар и вложение связываются с владельцами", t => {
  const db = openDb(":memory:");
  t.after(() => db.close());

  const userId = addUser(db, "mediauser");
  const chatId = Number(db.prepare(
    "INSERT INTO chats (type) VALUES ('dm')"
  ).run().lastInsertRowid);
  db.prepare("INSERT INTO members (chat_id, user_id) VALUES (?, ?)").run(chatId, userId);
  const messageId = Number(db.prepare(
    "INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, ?, ?, ?)"
  ).run(chatId, userId, "тест", Date.now()).lastInsertRowid);

  const now = Date.now();
  const mediaId = Number(db.prepare(`
    INSERT INTO media_files
      (owner_id, storage_key, original_name, media_type, mime_type, size_bytes, sha256, status, created_at, updated_at)
    VALUES (?, ?, ?, 'image', 'image/jpeg', 12000, ?, 'ready', ?, ?)
  `).run(userId, "avatars/ab/cd/random-file.jpg", "avatar.jpg", "a".repeat(64), now, now).lastInsertRowid);

  db.prepare(`
    INSERT INTO media_variants
      (media_id, variant_name, storage_key, mime_type, size_bytes, width, height, created_at)
    VALUES (?, 'thumbnail', ?, 'image/webp', 1500, 96, 96, ?)
  `).run(mediaId, "thumbnails/ab/cd/random-file.webp", now);

  db.prepare(
    "INSERT INTO user_avatars (user_id, media_id, updated_at) VALUES (?, ?, ?)"
  ).run(userId, mediaId, now);
  db.prepare(
    "INSERT INTO message_attachments (message_id, media_id, position, created_at) VALUES (?, ?, 0, ?)"
  ).run(messageId, mediaId, now);

  assert.deepStrictEqual(
    { ...db.prepare(`
      SELECT u.login, f.media_type, f.mime_type, a.updated_at
      FROM user_avatars a
      JOIN users u ON u.id = a.user_id
      JOIN media_files f ON f.id = a.media_id
      WHERE a.user_id = ?
    `).get(userId) },
    { login: "mediauser", media_type: "image", mime_type: "image/jpeg", updated_at: now }
  );
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM message_attachments WHERE message_id = ?").get(messageId).n,
    1
  );
  assert.strictEqual(
    db.prepare("SELECT COUNT(*) AS n FROM media_variants WHERE media_id = ?").get(mediaId).n,
    1
  );
});

test("ограничения запрещают неверные типы, MIME, размеры и дубли вариантов", t => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const userId = addUser(db, "constraintuser");
  const now = Date.now();

  assert.throws(() => db.prepare(`
    INSERT INTO media_files
      (owner_id, storage_key, media_type, mime_type, size_bytes, created_at, updated_at)
    VALUES (?, 'bad/type', 'audio', 'audio/mpeg', 10, ?, ?)
  `).run(userId, now, now));

  assert.throws(() => db.prepare(`
    INSERT INTO media_files
      (owner_id, storage_key, media_type, mime_type, size_bytes, created_at, updated_at)
    VALUES (?, 'bad/mime', 'image', 'video/mp4', 10, ?, ?)
  `).run(userId, now, now));

  assert.throws(() => db.prepare(`
    INSERT INTO media_files
      (owner_id, storage_key, media_type, mime_type, size_bytes, created_at, updated_at)
    VALUES (?, 'bad/size', 'video', 'video/mp4', 0, ?, ?)
  `).run(userId, now, now));

  const mediaId = Number(db.prepare(`
    INSERT INTO media_files
      (owner_id, storage_key, media_type, mime_type, size_bytes, created_at, updated_at)
    VALUES (?, 'valid/image', 'image', 'image/png', 100, ?, ?)
  `).run(userId, now, now).lastInsertRowid);

  let variantNumber = 0;
  const addVariant = () => db.prepare(`
    INSERT INTO media_variants
      (media_id, variant_name, storage_key, mime_type, size_bytes, created_at)
    VALUES (?, 'thumbnail', ?, 'image/webp', 20, ?)
  `).run(mediaId, "variant-" + (++variantNumber), now);
  addVariant();
  assert.throws(addVariant, /UNIQUE constraint failed/);
});

test("удаление сообщения удаляет связи вложений, а используемый аватар нельзя удалить случайно", t => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const userId = addUser(db, "cascadeuser");
  const chatId = Number(db.prepare("INSERT INTO chats (type) VALUES ('dm')").run().lastInsertRowid);
  const messageId = Number(db.prepare(
    "INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, ?, 'x', ?)"
  ).run(chatId, userId, Date.now()).lastInsertRowid);
  const now = Date.now();
  const mediaId = Number(db.prepare(`
    INSERT INTO media_files
      (owner_id, storage_key, media_type, mime_type, size_bytes, created_at, updated_at)
    VALUES (?, 'cascade/image', 'image', 'image/jpeg', 50, ?, ?)
  `).run(userId, now, now).lastInsertRowid);

  db.prepare(
    "INSERT INTO user_avatars (user_id, media_id, updated_at) VALUES (?, ?, ?)"
  ).run(userId, mediaId, now);
  db.prepare(
    "INSERT INTO message_attachments (message_id, media_id, created_at) VALUES (?, ?, ?)"
  ).run(messageId, mediaId, now);

  db.prepare("DELETE FROM messages WHERE id = ?").run(messageId);
  assert.strictEqual(db.prepare("SELECT COUNT(*) AS n FROM message_attachments").get().n, 0);
  assert.throws(() => db.prepare("DELETE FROM media_files WHERE id = ?").run(mediaId), /FOREIGN KEY constraint failed/);
});

test("повторное открытие существующей БД не теряет данные и повторно применяет схему безопасно", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "avorerxm-media-schema-"));
  const file = path.join(dir, "test.db");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let db = openDb(file);
  const userId = addUser(db, "legacyuser");
  db.close();

  db = openDb(file);
  try {
    assert.strictEqual(db.prepare("SELECT login FROM users WHERE id = ?").get(userId).login, "legacyuser");
    const tables = tableNames(db);
    for (const name of ["media_files", "media_variants", "user_avatars", "message_attachments"]) {
      assert.ok(tables.has(name), "После повторного открытия отсутствует " + name);
    }
    assert.strictEqual(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  } finally {
    db.close();
  }
});
