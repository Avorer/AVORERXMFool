const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { openDb } = require("./db");
const { createMessageMediaHandler } = require("./message-media");
const { FILE_MAX, cleanName, mimeOf, extensionOf, dispositionOf } = require("./file-types");
const { previewOf } = require("./notify-settings");

const ORIGIN = "https://xm.avorerxml.ru";

test("имена файлов очищаются, расширения и MIME определяются", () => {
  assert.equal(cleanName("../../etc/passwd"), "_.._etc_passwd");
  assert.equal(cleanName("a/b\\c:d*e?.txt"), "a_b_c_d_e_.txt");
  assert.equal(cleanName("   "), "file");
  assert.equal(cleanName(".hidden"), "hidden");
  assert.equal(cleanName("отчёт 2026.docx"), "отчёт 2026.docx");
  const long = cleanName("я".repeat(300) + ".pdf");
  assert.ok(long.length <= 120 && long.endsWith(".pdf"));
  assert.equal(extensionOf("Setup.EXE"), "exe");
  assert.equal(extensionOf("noext"), "");
  assert.equal(mimeOf("app.apk"), "application/vnd.android.package-archive");
  assert.equal(mimeOf("a.pdf"), "application/pdf");
  assert.equal(mimeOf("page.html"), "application/octet-stream");   // не показывается браузером
  assert.equal(mimeOf("pic.svg"), "application/octet-stream");
  assert.equal(mimeOf("file.unknownext"), "application/octet-stream");
  assert.equal(mimeOf("noext"), "application/octet-stream");
  const d = dispositionOf("отчёт \"1\".pdf");
  assert.match(d, /^attachment; filename="/);
  assert.match(d, /filename\*=UTF-8''%D0%BE/);
});
test("предпросмотр уведомления для файла", () => {
  assert.equal(previewOf({ attachments: [{ mediaType: "file" }] }), "Файл");
  assert.equal(previewOf({ attachments: [{ mediaType: "video" }] }), "Видео");
  assert.equal(previewOf({ attachments: [{ mediaType: "file", name: "voice_12.webm" }] }), "Голосовое сообщение");
  assert.equal(previewOf({ attachments: [{ mediaType: "file", name: "voice_x.webm" }] }), "Файл");
});

async function setup(t) {
  const db = openDb(":memory:");
  const user = Number(db.prepare("INSERT INTO users(login,password,created_at) VALUES('alice','hash',?)").run(Date.now()).lastInsertRowid);
  const outsider = Number(db.prepare("INSERT INTO users(login,password,created_at) VALUES('carol','hash',?)").run(Date.now()).lastInsertRowid);
  const chat = Number(db.prepare("INSERT INTO chats(type) VALUES('dm')").run().lastInsertRowid);
  db.prepare("INSERT INTO members(chat_id,user_id) VALUES(?,?)").run(chat, user);
  const tokens = {};
  for (const [name, id] of [["alice", user], ["carol", outsider]]) {
    tokens[name] = crypto.randomBytes(32).toString("base64url");
    db.prepare("INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,?)").run(crypto.createHash("sha256").update(tokens[name]).digest("hex"), id, Date.now() + 60000);
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "avorerxm-files-"));
  const handler = createMessageMediaHandler({ db, mediaDir: dir, allowedOrigins: [ORIGIN], resolveSession(value) {
    const hash = crypto.createHash("sha256").update(value).digest("hex");
    return db.prepare("SELECT u.id,u.login FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?").get(hash, Date.now()) || null;
  } });
  const server = http.createServer(async (req, res) => { if (!await handler(req, res, new URL(req.url, "http://localhost"))) res.writeHead(404).end(); });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close(); await fs.rm(dir, { recursive: true, force: true }); });
  const request = (url, options = {}) => fetch("http://127.0.0.1:" + server.address().port + url, { ...options, headers: { Origin: ORIGIN, Authorization: "Bearer " + tokens[options.as || "alice"], ...(options.headers || {}) } });
  return { db, user, chat, request, dir };
}

test("файл загружается в каталог files, скачивается только как вложение участником чата", async t => {
  const { db, user, chat, request, dir } = await setup(t);
  const body = Buffer.from("MZ\u0090 pretend executable");
  const name = encodeURIComponent("Установщик 1.0.exe");
  assert.equal((await request("/media/upload?type=file&name=" + name, { method: "POST", body, headers: { Authorization: "" } })).status, 401);
  const uploaded = await request("/media/upload?type=file&name=" + name, { method: "POST", body });
  assert.equal(uploaded.status, 201);
  const info = await uploaded.json();
  assert.deepEqual([info.mediaType, info.name, info.sizeBytes], ["file", "Установщик 1.0.exe", body.length]);
  const row = db.prepare("SELECT * FROM media_files WHERE id=?").get(info.mediaId);
  assert.equal(row.owner_id, user);
  assert.equal(row.media_type, "file");
  assert.equal(row.original_name, "Установщик 1.0.exe");
  assert.match(row.storage_key, /^files\/[0-9a-f]{64}\.bin$/);   // расширение на диске не сохраняется
  assert.equal(row.sha256, crypto.createHash("sha256").update(body).digest("hex"));
  assert.deepEqual(await fs.readFile(path.join(dir, row.storage_key)), body);
  // до привязки к сообщению и вне чата — 404
  assert.equal((await request("/media/file/" + info.mediaId)).status, 404);
  const message = Number(db.prepare("INSERT INTO messages(chat_id,sender_id,text,created_at) VALUES(?,?,?,?)").run(chat, user, "", Date.now()).lastInsertRowid);
  db.prepare("INSERT INTO message_attachments(message_id,media_id,position,created_at) VALUES(?,?,0,?)").run(message, info.mediaId, Date.now());
  assert.equal((await request("/media/file/" + info.mediaId, { as: "carol" })).status, 404);
  const downloaded = await request("/media/file/" + info.mediaId);
  assert.equal(downloaded.status, 200);
  assert.match(downloaded.headers.get("content-disposition"), /^attachment; filename="/);
  assert.match(downloaded.headers.get("content-disposition"), /filename\*=UTF-8''%D0%A3/);
  assert.equal(downloaded.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), body);
  const partial = await request("/media/file/" + info.mediaId, { headers: { Range: "bytes=0-1" } });
  assert.equal(partial.status, 206);
});
test("html и svg отдаются как application/octet-stream, имя без путей", async t => {
  const { db, user, chat, request } = await setup(t);
  const uploaded = await request("/media/upload?type=file&name=" + encodeURIComponent("../x/page.html"), { method: "POST", body: Buffer.from("<script>alert(1)</script>") });
  const info = await uploaded.json();
  assert.equal(info.name, "_x_page.html");
  assert.equal(info.mimeType, "application/octet-stream");
  const message = Number(db.prepare("INSERT INTO messages(chat_id,sender_id,text,created_at) VALUES(?,?,?,?)").run(chat, user, "", Date.now()).lastInsertRowid);
  db.prepare("INSERT INTO message_attachments(message_id,media_id,position,created_at) VALUES(?,?,0,?)").run(message, info.mediaId, Date.now());
  const downloaded = await request("/media/file/" + info.mediaId);
  assert.equal(downloaded.headers.get("content-type"), "application/octet-stream");
  assert.match(downloaded.headers.get("content-security-policy"), /sandbox/);
});
test("пустой и слишком большой файл отклоняются", async t => {
  const { request, db } = await setup(t);
  assert.equal((await request("/media/upload?type=file&name=a.txt", { method: "POST", body: Buffer.alloc(0) })).status, 400);
  const big = await request("/media/upload?type=file&name=a.bin", { method: "POST", body: Buffer.alloc(1), headers: { "Content-Length": String(FILE_MAX + 1) } }).catch(() => null);
  if (big) assert.equal(big.status, 413);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_files").get().n, 0);
  assert.equal((await request("/media/upload?type=zip&name=a.zip", { method: "POST", body: Buffer.from("x") })).status, 400);
});
test("старая база: media_files пересоздаётся с поддержкой файлов, данные и счётчик id сохраняются", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "avorerxm-migrate-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "old.db");
  const old = new DatabaseSync(file);
  old.exec(`PRAGMA foreign_keys = OFF;
    CREATE TABLE media_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      storage_key TEXT NOT NULL UNIQUE,
      original_name TEXT,
      media_type TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
      mime_type TEXT NOT NULL CHECK ((media_type = 'image' AND mime_type LIKE 'image/%') OR (media_type = 'video' AND mime_type LIKE 'video/%')),
      size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
      sha256 TEXT, width INTEGER, height INTEGER, duration_ms INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready', 'failed', 'deleted')),
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
    );
    INSERT INTO media_files (owner_id,storage_key,original_name,media_type,mime_type,size_bytes,status,created_at,updated_at) VALUES (1,'messages/a.png','file.png','image','image/png',10,'ready',1,1);
    INSERT INTO media_files (owner_id,storage_key,original_name,media_type,mime_type,size_bytes,status,created_at,updated_at) VALUES (1,'messages/b.png','file.png','image','image/png',10,'ready',1,1);
    DELETE FROM media_files WHERE id = 2;`);
  old.close();
  const db = openDb(file);
  assert.equal(db.prepare("SELECT storage_key FROM media_files").all().length, 1);
  db.exec("PRAGMA foreign_keys = OFF");
  db.prepare("INSERT INTO users(id,login,password,created_at) VALUES(1,'u','h',1)").run();
  db.exec("PRAGMA foreign_keys = ON");
  const id = Number(db.prepare("INSERT INTO media_files (owner_id,storage_key,original_name,media_type,mime_type,size_bytes,status,created_at,updated_at) VALUES (1,'files/x.bin','a.apk','file','application/vnd.android.package-archive',5,'ready',1,1)").run().lastInsertRowid);
  assert.equal(id, 3);   // id 2 не используется повторно
  assert.throws(() => db.prepare("INSERT INTO media_files (owner_id,storage_key,media_type,mime_type,size_bytes,status,created_at,updated_at) VALUES (1,'z','image','application/zip',5,'ready',1,1)").run());
  assert.throws(() => db.prepare("INSERT INTO media_files (owner_id,storage_key,media_type,mime_type,size_bytes,status,created_at,updated_at) VALUES (99,'q','file','a/b',5,'ready',1,1)").run());   // внешние ключи работают
  db.close();
  const again = openDb(file);   // повторное открытие ничего не ломает
  t.after(() => again.close());
  assert.equal(again.prepare("SELECT COUNT(*) AS n FROM media_files").get().n, 2);
});
