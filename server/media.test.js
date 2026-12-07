const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const crypto = require("node:crypto");
const { openDb } = require("./db");
const { createMediaHandler, imageInfo, AVATAR_MAX_BYTES } = require("./media");

const ORIGIN = "https://xm.avorerxml.ru";
// Небольшой PNG 1×1 для тестов; содержимое проверяется по сигнатуре и IHDR.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p1sAAAAASUVORK5CYII=",
  "base64"
);

async function setup(t, withStorage = true) {
  const db = openDb(":memory:");
  const userId = Number(db.prepare(
    "INSERT INTO users (login, password, created_at) VALUES ('alice', 'hash', ?)"
  ).run(Date.now()).lastInsertRowid);
  const token = crypto.randomBytes(32).toString("base64url");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  db.prepare("INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .run(tokenHash, userId, Date.now() + 60000);

  const temp = await fs.mkdtemp(path.join(os.tmpdir(), "avorerxm-media-"));
  const mediaDir = withStorage ? path.join(temp, "media") : "";
  const handler = createMediaHandler({
    db, mediaDir, allowedOrigins: [ORIGIN],
    resolveSession(value) {
      const hash = crypto.createHash("sha256").update(value).digest("hex");
      return db.prepare(`SELECT u.id, u.login FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = ? AND s.expires_at > ?`).get(hash, Date.now()) || null;
    }
  });
  const server = http.createServer(async (req, res) => {
    const handled = await handler(req, res, new URL(req.url, "http://localhost"));
    if (!handled) { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    db.close();
    await fs.rm(temp, { recursive: true, force: true });
  });
  const request = (url, options = {}) => fetch(base + url, {
    ...options,
    headers: {
      ...(options.headers || {}),
      Origin: (options.headers && options.headers.Origin) || ORIGIN,
      ...(options.auth === false ? {} : { Authorization: "Bearer " + token })
    }
  });
  return { db, userId, request, base };
}

test("PNG определяется по содержимому, а не по имени или MIME клиента", () => {
  const info = imageInfo(PNG);
  assert.equal(info.mimeType, "image/png");
  assert.equal(info.width, 1);
  assert.equal(info.height, 1);
  assert.throws(() => imageInfo(Buffer.from("<svg></svg>")), /Поддерживаются только/);
  assert.throws(() => imageInfo(Buffer.alloc(0)), /Размер изображения/);
});

test("загрузка, получение и замена аватарки требуют действующий сеанс", async t => {
  const { db, userId, request } = await setup(t);
  const anonymous = await request("/media/avatar", {
    method: "POST", auth: false, body: PNG
  });
  assert.equal(anonymous.status, 401);

  const uploaded = await request("/media/avatar", {
    method: "POST", headers: { "Content-Type": "image/png" }, body: PNG
  });
  assert.equal(uploaded.status, 201);
  const result = await uploaded.json();
  assert.equal(result.ok, true);
  assert.equal(result.userId, userId);
  assert.equal(result.url, "/media/avatar/" + userId);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM user_avatars").get().n, 1);

  const downloaded = await request("/media/avatar?login=alice");
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), PNG);

  const previousId = result.mediaId;
  const replaced = await request("/media/avatar", { method: "POST", body: PNG });
  assert.equal(replaced.status, 201);
  const replacement = await replaced.json();
  assert.notEqual(replacement.mediaId, previousId);
  assert.equal(
    db.prepare("SELECT media_id FROM user_avatars WHERE user_id = ?").get(userId).media_id,
    replacement.mediaId
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_files WHERE status = 'ready'").get().n, 1);
});

test("удаление аватарки убирает публичную связь с файлом", async t => {
  const { db, userId, request } = await setup(t);
  await request("/media/avatar", { method: "POST", body: PNG });
  const removed = await request("/media/avatar", { method: "DELETE" });
  assert.equal(removed.status, 200);
  assert.equal((await removed.json()).deleted, true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM media_files").get().n, 0);
  const missing = await request("/media/avatar/" + userId);
  assert.equal(missing.status, 404);
});

test("проверяются формат, размер и Origin", async t => {
  const { request } = await setup(t);
  const invalid = await request("/media/avatar", {
    method: "POST", headers: { Origin: ORIGIN }, body: Buffer.from("not an image")
  });
  assert.equal(invalid.status, 415);

  const oversized = await request("/media/avatar", {
    method: "POST", body: Buffer.alloc(AVATAR_MAX_BYTES + 1)
  });
  assert.equal(oversized.status, 413);

});

test("чужой Origin и неразрешённый метод отклоняются", async t => {
  const { request } = await setup(t);
  const forbidden = await request("/media/avatar", {
    method: "POST", headers: { Origin: "https://evil.example" }, body: PNG
  });
  assert.equal(forbidden.status, 403);
  const method = await request("/media/avatar", { method: "PUT", body: PNG });
  assert.equal(method.status, 405);
});

test("при ненастроенном каталоге запись не начинается", async t => {
  const { request } = await setup(t, false);
  const response = await request("/media/avatar", { method: "POST", body: PNG });
  assert.equal(response.status, 503);
});


test("аватар группы доступен участникам, но менять его могут только владелец и администраторы", async t => {
  const { db, userId, request, base } = await setup(t);
  const now = Date.now();
  const bobId = Number(db.prepare("INSERT INTO users (login, password, created_at) VALUES ('bob', 'hash', ?)").run(now).lastInsertRowid);
  const chatId = Number(db.prepare("INSERT INTO chats (type, name) VALUES ('group', 'Группа')").run().lastInsertRowid);
  db.prepare("INSERT INTO members (chat_id,user_id) VALUES (?,?), (?,?)").run(chatId,userId,chatId,bobId);
  db.prepare("INSERT INTO group_settings (chat_id, admins_only, updated_at) VALUES (?,0,?)").run(chatId,now);
  db.prepare("INSERT INTO group_roles (chat_id,user_id,role,created_at) VALUES (?,?,'owner',?)").run(chatId,userId,now);
  const bobToken = crypto.randomBytes(32).toString("base64url"), bobHash = crypto.createHash("sha256").update(bobToken).digest("hex");
  db.prepare("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,?)").run(bobHash,bobId,now+60000);
  const bobRequest = (url, options={}) => fetch(base + url, { ...options, headers: {
    Origin: ORIGIN, Authorization: "Bearer " + bobToken, ...(options.headers || {})
  }});
  const uploaded = await request("/media/group-avatar/" + chatId, { method:"POST", body:PNG });
  assert.equal(uploaded.status,201);
  const denied = await bobRequest("/media/group-avatar/" + chatId, { method:"POST", body:PNG });
  assert.equal(denied.status,403);
  const visible = await bobRequest("/media/group-avatar/" + chatId);
  assert.equal(visible.status,200);
  assert.deepEqual(Buffer.from(await visible.arrayBuffer()),PNG);
  const removed = await request("/media/group-avatar/" + chatId,{method:"DELETE"});
  assert.equal(removed.status,200);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM group_avatars").get().n,0);
});
