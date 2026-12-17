const fs = require("node:fs/promises");
const { renameSync, unlinkSync } = require("node:fs");
const path = require("node:path");
const { createHash, randomBytes } = require("node:crypto");
const { gunzipSync } = require("node:zlib");
const { imageSize } = require("./image-size");

const MIME = { png: "image/png", webp: "image/webp", webm: "video/webm", tgs: "application/json" };
const MAX_FILE = 1024 * 1024;
const MAX_SET = 200;
const MAX_USER_SETS = 30;
const PAGE = 40;
const sha = data => createHash("sha256").update(data).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SET_NAME = /^[a-zA-Z0-9_]{1,128}$/;

class StickerError extends Error {
  constructor(message, code = "sticker_error") {
    super(message);
    this.code = code;
  }
}

function installStickerSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_bot_links (
      telegram_id TEXT PRIMARY KEY, user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
      grant_id TEXT NOT NULL UNIQUE, linked_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS telegram_link_tokens (
      hash TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS telegram_link_tokens_expiry ON telegram_link_tokens(expires_at);
    CREATE TABLE IF NOT EXISTS sticker_sets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source_key TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL, sticker_type TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stickers (
      id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_file_id TEXT NOT NULL UNIQUE, emoji TEXT NOT NULL,
      format TEXT NOT NULL CHECK (format IN ('png','webp','webm','tgs')),
      storage_key TEXT NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sticker_set_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT, set_id INTEGER NOT NULL REFERENCES sticker_sets(id) ON DELETE CASCADE,
      sticker_id INTEGER NOT NULL REFERENCES stickers(id), UNIQUE(set_id, sticker_id)
    );
    CREATE INDEX IF NOT EXISTS sticker_set_items_sticker ON sticker_set_items(sticker_id, set_id);
    CREATE INDEX IF NOT EXISTS sticker_set_items_page ON sticker_set_items(set_id, id);
    CREATE TABLE IF NOT EXISTS user_sticker_sets (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      set_id INTEGER NOT NULL REFERENCES sticker_sets(id) ON DELETE CASCADE,
      added_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, set_id)
    );
    CREATE TABLE IF NOT EXISTS message_stickers (
      message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      sticker_id INTEGER NOT NULL REFERENCES stickers(id)
    );
    CREATE INDEX IF NOT EXISTS message_stickers_file ON message_stickers(sticker_id, message_id);
    CREATE TABLE IF NOT EXISTS sticker_import_jobs (
      id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      telegram_id TEXT NOT NULL, grant_id TEXT NOT NULL, status TEXT NOT NULL
        CHECK (status IN ('offered','queued','importing','succeeded','failed','cancelled')),
      payload TEXT, import_mode TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sticker_import_jobs_queue ON sticker_import_jobs(status, updated_at);
    CREATE INDEX IF NOT EXISTS sticker_import_jobs_user ON sticker_import_jobs(user_id, status);
  `);
  if (!db.prepare("PRAGMA table_info(user_sticker_sets)").all().some(column => column.name === "added_at")) {
    db.exec("ALTER TABLE user_sticker_sets ADD COLUMN added_at INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE user_sticker_sets SET added_at=set_id WHERE added_at=0");
  }
  // порядок наборов в панели стикеров задаёт сам пользователь; прежний порядок — по номеру набора
  if (!db.prepare("PRAGMA table_info(user_sticker_sets)").all().some(column => column.name === "position")) {
    db.exec("ALTER TABLE user_sticker_sets ADD COLUMN position INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE user_sticker_sets SET position=set_id");
  }
}

function stickerSource(value) {
  if (!value || typeof value.file_id !== "string" || !/^[\w-]{1,512}$/.test(value.file_id) ||
      typeof value.file_unique_id !== "string" || !/^[\w-]{1,128}$/.test(value.file_unique_id) ||
      ![value.width, value.height].every(n => Number.isInteger(n) && n > 0 && n <= 512) ||
      (value.is_animated && value.is_video)) throw new StickerError("Telegram вернул некорректный стикер.");
  return {
    fileId: value.file_id, uniqueId: value.file_unique_id, width: value.width, height: value.height,
    emoji: typeof value.emoji === "string" ? value.emoji.slice(0, 40) : "",
    setName: typeof value.set_name === "string" && SET_NAME.test(value.set_name) ? value.set_name : "",
    kind: value.is_animated ? "tgs" : value.is_video ? "webm" : "image"
  };
}

function validateFile(source, bytes) {
  const invalid = () => new StickerError("Telegram вернул файл стикера в неподдерживаемом формате.");
  if (!bytes.length || bytes.length > MAX_FILE) throw invalid();
  if (source.kind === "tgs") {
    try {
      const animation = JSON.parse(gunzipSync(bytes, { maxOutputLength: 2 * MAX_FILE }).toString("utf8"));
      if (!animation || animation.w !== source.width || animation.h !== source.height ||
          !Number.isFinite(animation.fr) || animation.fr < 1 || animation.fr > 60 ||
          !Number.isFinite(animation.ip) || !Number.isFinite(animation.op) || animation.ip < 0 ||
          animation.op <= animation.ip || animation.op - animation.ip > 4 * animation.fr ||
          !Array.isArray(animation.layers) || animation.layers.length > 200 ||
          (animation.assets !== undefined && (!Array.isArray(animation.assets) || animation.assets.length > 200 ||
            animation.assets.some(a => !a || typeof a !== "object" || "p" in a || "u" in a)))) throw invalid();
      return { format: "tgs", bytes: Buffer.from(JSON.stringify(animation)) };
    } catch { throw invalid(); }
  }
  if (source.kind === "webm") {
    if (bytes.length < 20 || bytes.readUInt32BE(0) !== 0x1a45dfa3 || !bytes.subarray(4, 128).includes("webm")) throw invalid();
    return { format: "webm", bytes };
  }
  const webp = bytes.length > 30 && bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP" && bytes.readUInt32LE(4) === bytes.length - 8;
  const png = bytes.length > 32 && bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) &&
    bytes.toString("ascii", 12, 16) === "IHDR";
  const size = (webp || png) && imageSize(bytes);
  if (!size || size.width !== source.width || size.height !== source.height) throw invalid();
  return { format: webp ? "webp" : "png", bytes };
}

function createStickerStore({ db, mediaDir, allowedOrigins, resolveSession }) {
  const sql = query => db.prepare(query);
  const linkTtl = 5 * 60_000;
  const offerTtl = 15 * 60_000;
  const root = mediaDir ? path.resolve(mediaDir, "stickers") : "";
  const libraryAccess = `SELECT 1 FROM sticker_set_items i JOIN user_sticker_sets u ON u.set_id=i.set_id
    WHERE i.sticker_id=? AND u.user_id=?`;
  const messageAccess = `SELECT 1 FROM message_stickers s JOIN messages m ON m.id=s.message_id
    JOIN members u ON u.chat_id=m.chat_id WHERE s.sticker_id=? AND u.user_id=?`;

  // набор из чата виден тому, кто видит в своих чатах хотя бы один его стикер: так можно посмотреть пак перед добавлением
  const packAccess = `SELECT 1 FROM sticker_set_items i JOIN sticker_set_items j ON j.set_id=i.set_id
    JOIN message_stickers s ON s.sticker_id=j.sticker_id JOIN messages m ON m.id=s.message_id
    JOIN members u ON u.chat_id=m.chat_id WHERE i.sticker_id=? AND u.user_id=? LIMIT 1`;

  function transaction(operation) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function issueToken(telegramId, userId = null) {
    const token = secret();
    sql("INSERT INTO telegram_link_tokens VALUES (?,?,?,?)").run(sha(token), telegramId, Date.now() + linkTtl, userId);
    return token;
  }
  function beginLink(telegramId) {
    return transaction(() => {
      sql("DELETE FROM telegram_link_tokens WHERE telegram_id=?").run(telegramId);
      return issueToken(telegramId);
    });
  }
  function authorizeLink(userId, token) {
    if (typeof token !== "string" || !TOKEN.test(token)) throw new StickerError("Ссылка для привязки недействительна.");
    return transaction(() => {
      const row = sql("SELECT * FROM telegram_link_tokens WHERE hash=? AND user_id IS NULL AND expires_at>?")
        .get(sha(token), Date.now());
      if (!row) throw new StickerError("Ссылка уже использована или устарела. Запросите новую в боте.");
      const userLink = sql("SELECT telegram_id FROM telegram_bot_links WHERE user_id=?").get(userId);
      if (userLink && userLink.telegram_id !== row.telegram_id) throw new StickerError("Сначала отключите текущий Telegram в настройках.");
      sql("DELETE FROM telegram_link_tokens WHERE telegram_id=? OR user_id=?").run(row.telegram_id, userId);
      return issueToken(row.telegram_id, userId);
    });
  }
  function completeLink(telegramId, token) {
    if (!TOKEN.test(token)) throw new StickerError("Ссылка для подтверждения недействительна.");
    return transaction(() => {
      const row = sql("SELECT user_id FROM telegram_link_tokens WHERE hash=? AND telegram_id=? AND user_id IS NOT NULL AND expires_at>?")
        .get(sha(token), telegramId, Date.now());
      if (!row) throw new StickerError("Ссылка уже использована, устарела или выпущена для другого Telegram.");
      const existing = sql("SELECT telegram_id,user_id FROM telegram_bot_links WHERE telegram_id=? OR user_id=?").all(telegramId, row.user_id);
      if (existing.some(link => link.telegram_id !== telegramId || link.user_id !== row.user_id))
        throw new StickerError("Сначала отключите текущую привязку в настройках AXML.");
      sql("INSERT OR IGNORE INTO telegram_bot_links VALUES (?,?,?,?)").run(telegramId, row.user_id, secret(), Date.now());
      sql("DELETE FROM telegram_link_tokens WHERE telegram_id=? OR user_id=?").run(telegramId, row.user_id);
      return row.user_id;
    });
  }
  function revoke(userId) {
    return transaction(() => {
      const link = sql("DELETE FROM telegram_bot_links WHERE user_id=? RETURNING telegram_id").get(userId);
      sql("DELETE FROM telegram_link_tokens WHERE user_id=? OR telegram_id=?").run(userId, link?.telegram_id ?? null);
      sql(`UPDATE sticker_import_jobs SET status='cancelled', payload=NULL, updated_at=?
        WHERE user_id=? AND status IN ('offered','queued','importing')`).run(Date.now(), userId);
    });
  }

  function offer(telegramId, sticker) {
    const link = sql("SELECT user_id,grant_id FROM telegram_bot_links WHERE telegram_id=?").get(telegramId);
    if (!link) return null;
    const source = stickerSource(sticker);
    if (source.setName) {
      const existingSet = sql(`SELECT s.id,s.title FROM user_sticker_sets u
        JOIN sticker_sets s ON s.id=u.set_id
        WHERE u.user_id=? AND s.source_key=?`).get(link.user_id, "telegram:" + source.setName.toLowerCase());
      if (existingSet) {
        const now = Date.now(), id = randomBytes(12).toString("base64url");
        sql("DELETE FROM sticker_import_jobs WHERE user_id=? AND status='offered'").run(link.user_id);
        sql(`INSERT INTO sticker_import_jobs (id,user_id,telegram_id,grant_id,status,payload,created_at,updated_at)
          VALUES (?,?,?,?,'offered',?,?,?)`).run(id, link.user_id, telegramId, link.grant_id, JSON.stringify(source), now, now);
        return { alreadyAdded: true, setTitle: existingSet.title, id };
      }
    }
    const existingSticker = sql(`SELECT 1 FROM user_sticker_sets u
      JOIN sticker_set_items i ON i.set_id=u.set_id
      JOIN stickers s ON s.id=i.sticker_id
      WHERE u.user_id=? AND s.telegram_file_id=? LIMIT 1`).get(link.user_id, source.uniqueId);
    if (existingSticker && !source.setName) return { alreadyAddedSticker: true };
    const now = Date.now(), id = randomBytes(12).toString("base64url");
    sql("DELETE FROM sticker_import_jobs WHERE user_id=? AND status='offered'").run(link.user_id);
    sql(`INSERT INTO sticker_import_jobs (id,user_id,telegram_id,grant_id,status,payload,created_at,updated_at)
      VALUES (?,?,?,?,'offered',?,?,?)`).run(id, link.user_id, telegramId, link.grant_id, JSON.stringify(source), now, now);
    return { id, hasSet: !!source.setName, singleAlreadyAdded: !!existingSticker };
  }
  function enqueue(telegramId, id, mode) {
    return transaction(() => {
      const job = sql(`SELECT j.* FROM sticker_import_jobs j JOIN telegram_bot_links l ON l.grant_id=j.grant_id
        WHERE j.id=? AND j.telegram_id=? AND j.status='offered' AND j.created_at>?`).get(id, telegramId, Date.now() - offerTtl);
      if (!job) throw new StickerError("Выбор устарел. Отправьте стикер ещё раз.");
      if (["set", "update"].includes(mode) && !JSON.parse(job.payload).setName)
        throw new StickerError("У стикера нет набора.");
      if (sql("SELECT 1 FROM sticker_import_jobs WHERE user_id=? AND status IN ('queued','importing')").get(job.user_id))
        throw new StickerError("Дождитесь окончания текущего импорта.");
      const recent = sql(`SELECT COUNT(*) AS n FROM sticker_import_jobs WHERE user_id=? AND updated_at>?
        AND status IN ('succeeded','failed')`).get(job.user_id, Date.now() - 60 * 60_000).n;
      if (recent >= 20) throw new StickerError("Слишком много попыток импорта. Попробуйте позже.");
      if (sql("SELECT COUNT(*) AS n FROM sticker_import_jobs WHERE status='queued'").get().n >= 30)
        throw new StickerError("Очередь заполнена. Повторите попытку чуть позже.");
      sql("UPDATE sticker_import_jobs SET status='queued',import_mode=?,updated_at=? WHERE id=?").run(mode, Date.now(), id);
    });
  }
  function claim() {
    return sql(`UPDATE sticker_import_jobs SET status='importing',updated_at=? WHERE id=(
      SELECT id FROM sticker_import_jobs WHERE status='queued' ORDER BY updated_at LIMIT 1
    ) RETURNING *`).get(Date.now());
  }
  function mayImport(job) {
    return sql(`SELECT 1 FROM sticker_import_jobs j JOIN telegram_bot_links l ON l.grant_id=j.grant_id
      WHERE j.id=? AND j.status='importing'`).get(job.id);
  }
  async function importJob(job, telegram) {
    const source = JSON.parse(job.payload), wholeSet = ["set", "update"].includes(job.import_mode);
    if (!mayImport(job)) throw new StickerError("Доступ к импорту отозван.");
    const pack = wholeSet ? await telegram.getStickerSet(source.setName) : null;
    if (wholeSet && (!pack || !Array.isArray(pack.stickers) || !pack.stickers.length ||
        pack.stickers.length > MAX_SET || typeof pack.title !== "string"))
      throw new StickerError("Набор пуст или превышает лимит в " + MAX_SET + " стикеров.");
    const sources = wholeSet ? pack.stickers.map(stickerSource) : [source];
    const items = [];
    await fs.mkdir(root, { recursive: true, mode: 0o700 });
    const staging = await fs.mkdtemp(path.join(root, ".import-"));
    try {
      for (const sticker of new Map(sources.map(item => [item.uniqueId, item])).values()) {
        if (!mayImport(job)) throw new StickerError("Доступ к импорту отозван.");
        const existing = sql("SELECT id,storage_key FROM stickers WHERE telegram_file_id=?").get(sticker.uniqueId);
        if (existing && await fs.stat(path.join(root, existing.storage_key)).then(s => s.isFile(), () => false)) {
          items.push({ id: existing.id });
          continue;
        }
        const media = validateFile(sticker, await telegram.download(sticker.fileId));
        const key = sha(media.bytes) + "." + media.format;
        const temporary = path.join(staging, String(items.length));
        await fs.writeFile(temporary, media.bytes, { mode: 0o600, flag: "wx" });
        items.push({ ...sticker, key, format: media.format, temporary });
      }
      return saveImport(job, source, pack, items);
    } finally {
      await fs.rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }
  // у пользователя не больше MAX_USER_SETS наборов: сверх лимита уходит самый старый (кроме только что добавленного)
  function trimLibrary(userId, keepSetId, cleanupKeys) {
    let removedTitle = "";
    const count = sql(`SELECT COUNT(*) AS n FROM user_sticker_sets u
      JOIN sticker_sets s ON s.id=u.set_id
      WHERE u.user_id=? AND s.source_key NOT LIKE 'single:%'`).get(userId).n;
    if (count > MAX_USER_SETS) {
      const oldest = sql(`SELECT s.id,s.title FROM user_sticker_sets u
        JOIN sticker_sets s ON s.id=u.set_id WHERE u.user_id=?
        AND s.source_key NOT LIKE 'single:%'
        ORDER BY u.added_at ASC,u.rowid ASC LIMIT 1`).get(userId);
      if (oldest && oldest.id !== keepSetId) {
        removedTitle = oldest.title;
        sql("DELETE FROM user_sticker_sets WHERE user_id=? AND set_id=?").run(userId, oldest.id);
        sql(`DELETE FROM sticker_sets WHERE id=? AND NOT EXISTS
          (SELECT 1 FROM user_sticker_sets WHERE set_id=?)`).run(oldest.id, oldest.id);
        const orphaned = sql(`SELECT id,storage_key FROM stickers s
          WHERE NOT EXISTS (SELECT 1 FROM sticker_set_items i WHERE i.sticker_id=s.id)
            AND NOT EXISTS (SELECT 1 FROM message_stickers m WHERE m.sticker_id=s.id)`).all();
        for (const item of orphaned) {
          cleanupKeys.add(item.storage_key);
          sql("DELETE FROM stickers WHERE id=?").run(item.id);
        }
      }
    }
    return removedTitle;
  }
  function saveImport(job, source, pack, items) {
    const createdFiles = new Set(), cleanupKeys = new Set();
    try {
      const result = transaction(() => {
        if (!mayImport(job)) throw new StickerError("Доступ к импорту отозван.");
        const setKey = pack ? "telegram:" + source.setName.toLowerCase() : "single:" + job.user_id;
        const title = pack ? pack.title.trim().slice(0, 128) || source.setName : "Отдельные стикеры";
        const type = pack && ["regular", "mask", "custom_emoji"].includes(pack.sticker_type) ? pack.sticker_type : "regular";
        const set = sql(`INSERT INTO sticker_sets (source_key,title,sticker_type) VALUES (?,?,?)
          ON CONFLICT(source_key) DO UPDATE SET title=excluded.title,sticker_type=excluded.sticker_type RETURNING id`).get(setKey, title, type);
        const previousIds = job.import_mode === "update"
          ? sql("SELECT sticker_id FROM sticker_set_items WHERE set_id=?").all(set.id).map(row => row.sticker_id)
          : [];
        const currentIds = [];
        for (const item of items) {
          if (item.temporary) {
            renameSync(item.temporary, path.join(root, item.key));
            createdFiles.add(item.key);
          }
          const id = item.id ?? sql(`INSERT INTO stickers (telegram_file_id,emoji,format,storage_key,width,height) VALUES (?,?,?,?,?,?)
            ON CONFLICT(telegram_file_id) DO UPDATE SET format=excluded.format,storage_key=excluded.storage_key RETURNING id`)
            .get(item.uniqueId, item.emoji, item.format, item.key, item.width, item.height).id;
          currentIds.push(id);
          sql("INSERT OR IGNORE INTO sticker_set_items (set_id,sticker_id) VALUES (?,?)").run(set.id, id);
        }
        let added = 0, removed = 0;
        if (job.import_mode === "update") {
          const current = new Set(currentIds);
          const previous = new Set(previousIds);
          added = currentIds.filter(id => !previous.has(id)).length;
          removed = previousIds.filter(id => !current.has(id)).length;
          for (const id of previousIds) {
            if (!current.has(id)) sql("DELETE FROM sticker_set_items WHERE set_id=? AND sticker_id=?").run(set.id, id);
          }
          const orphaned = sql(`SELECT id,storage_key FROM stickers s
            WHERE NOT EXISTS (SELECT 1 FROM sticker_set_items i WHERE i.sticker_id=s.id)
              AND NOT EXISTS (SELECT 1 FROM message_stickers m WHERE m.sticker_id=s.id)`).all();
          for (const item of orphaned) {
            cleanupKeys.add(item.storage_key);
            sql("DELETE FROM stickers WHERE id=?").run(item.id);
          }
        }
        sql(`INSERT OR IGNORE INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,?,
          (SELECT COALESCE(MAX(position),0)+1 FROM user_sticker_sets WHERE user_id=?))`)
          .run(job.user_id, set.id, Date.now(), job.user_id);
        const removedTitle = trimLibrary(job.user_id, set.id, cleanupKeys);
        sql("UPDATE sticker_import_jobs SET status='succeeded',payload=NULL,updated_at=? WHERE id=?").run(Date.now(), job.id);
        return { count: items.length, title, removedTitle, added, removed };
      });
      for (const key of cleanupKeys) {
        if (sql("SELECT 1 FROM stickers WHERE storage_key=?").get(key)) continue;
        try { unlinkSync(path.join(root, key)); } catch {}
      }
      return result;
    } catch (error) {
      for (const key of createdFiles) {
        if (sql("SELECT 1 FROM stickers WHERE storage_key=?").get(key)) continue;
        try { unlinkSync(path.join(root, key)); } catch {}
      }
      throw error;
    }
  }
  function fail(job) {
    sql("UPDATE sticker_import_jobs SET status='failed',payload=NULL,updated_at=? WHERE id=? AND status='importing'").run(Date.now(), job.id);
  }
  function prune() {
    const now = Date.now();
    sql("DELETE FROM telegram_link_tokens WHERE expires_at<=?").run(now);
    sql(`DELETE FROM sticker_import_jobs WHERE (status='offered' AND created_at<=?) OR
      (status IN ('succeeded','failed','cancelled') AND updated_at<=?)`).run(now - offerTtl, now - 7 * 86400_000);
  }
  function recover() {
    sql("UPDATE sticker_import_jobs SET status='queued' WHERE status='importing'").run();
    prune();
  }

  function page(rows) {
    return { items: rows.slice(0, PAGE), next: rows.length > PAGE ? rows[PAGE - 1].cursor : null };
  }
  // курсор — порядковый номер набора в порядке пользователя
  function listSets(userId, after) {
    return page(sql(`SELECT id,cursor,title FROM (
        SELECT s.id AS id,s.title AS title,ROW_NUMBER() OVER (ORDER BY u.position,s.id) AS cursor
        FROM user_sticker_sets u JOIN sticker_sets s ON s.id=u.set_id WHERE u.user_id=?)
      WHERE cursor>? ORDER BY cursor LIMIT ?`).all(userId, after, PAGE + 1));
  }
  // окно «Управление стикерами»: все наборы по порядку, число стикеров и несколько примеров
  function manageSets(userId) {
    const sets = sql(`SELECT s.id,s.title,(SELECT COUNT(*) FROM sticker_set_items i WHERE i.set_id=s.id) AS count
      FROM user_sticker_sets u JOIN sticker_sets s ON s.id=u.set_id WHERE u.user_id=?
      ORDER BY u.position,s.id`).all(userId);
    return { items: sets.map(set => ({
      id: set.id, title: set.title, count: set.count,
      examples: sql(`SELECT s.id,s.emoji,s.format,s.width,s.height FROM sticker_set_items i
        JOIN stickers s ON s.id=i.sticker_id WHERE i.set_id=? ORDER BY i.id LIMIT 6`).all(set.id).map(row => ({ ...row }))
    })) };
  }
  // «Недавние»: последние стикеры, отправленные пользователем (и всё ещё лежащие в его наборах)
  const RECENT = 19;
  function recent(userId) {
    return { items: sql(`SELECT s.id,s.emoji,s.format,s.width,s.height FROM message_stickers ms
      JOIN messages m ON m.id=ms.message_id JOIN stickers s ON s.id=ms.sticker_id
      WHERE m.sender_id=? AND EXISTS (SELECT 1 FROM sticker_set_items i JOIN user_sticker_sets u ON u.set_id=i.set_id
        WHERE i.sticker_id=s.id AND u.user_id=?)
      GROUP BY s.id ORDER BY MAX(m.id) DESC LIMIT ?`).all(userId, userId, RECENT).map(row => ({ ...row })) };
  }
  function moveSet(userId, setId, direction) {
    if (direction !== "up" && direction !== "down") throw new StickerError("Некорректное направление.");
    transaction(() => {
      const ids = sql("SELECT set_id FROM user_sticker_sets WHERE user_id=? ORDER BY position,set_id").all(userId).map(row => row.set_id);
      const index = ids.indexOf(setId);
      if (index < 0) throw new StickerError("Набор не найден.");
      const other = index + (direction === "up" ? -1 : 1);
      if (other >= 0 && other < ids.length) [ids[index], ids[other]] = [ids[other], ids[index]];
      ids.forEach((id, order) => sql("UPDATE user_sticker_sets SET position=? WHERE user_id=? AND set_id=?").run(order + 1, userId, id));
    });
    return manageSets(userId);
  }
  // убирает набор только из библиотеки пользователя; общий набор и файлы удаляются, когда он никому не нужен
  function removeSet(userId, setId) {
    const keys = new Set();
    transaction(() => {
      if (!sql("DELETE FROM user_sticker_sets WHERE user_id=? AND set_id=?").run(userId, setId).changes) throw new StickerError("Набор не найден.");
      sql("DELETE FROM sticker_sets WHERE id=? AND NOT EXISTS (SELECT 1 FROM user_sticker_sets WHERE set_id=?)").run(setId, setId);
      const orphaned = sql(`SELECT id,storage_key FROM stickers s
        WHERE NOT EXISTS (SELECT 1 FROM sticker_set_items i WHERE i.sticker_id=s.id)
          AND NOT EXISTS (SELECT 1 FROM message_stickers m WHERE m.sticker_id=s.id)`).all();
      for (const item of orphaned) { keys.add(item.storage_key); sql("DELETE FROM stickers WHERE id=?").run(item.id); }
    });
    for (const key of keys) {
      if (sql("SELECT 1 FROM stickers WHERE storage_key=?").get(key)) continue;
      try { unlinkSync(path.join(root, key)); } catch {}
    }
    return manageSets(userId);
  }
  // окно набора по стикеру из чата: сам набор, все его стикеры и есть ли он у пользователя
  function packFor(userId, stickerId) {
    if (!sql(libraryAccess).get(stickerId, userId) && !sql(messageAccess).get(stickerId, userId))
      throw new StickerError("Стикер недоступен.", "sticker_not_found");
    const set = sql(`SELECT s.id,s.title,(u.user_id IS NOT NULL) AS installed FROM sticker_set_items i
      JOIN sticker_sets s ON s.id=i.set_id LEFT JOIN user_sticker_sets u ON u.set_id=s.id AND u.user_id=?
      WHERE i.sticker_id=? AND s.source_key NOT LIKE 'single:%' ORDER BY installed DESC,s.id LIMIT 1`).get(userId, stickerId);
    if (!set) {
      // стикер без набора: его можно добавить в «Отдельные стикеры» (или убрать оттуда)
      const mine = sql(`SELECT 1 FROM sticker_set_items i JOIN sticker_sets s ON s.id=i.set_id
        JOIN user_sticker_sets u ON u.set_id=s.id AND u.user_id=? WHERE i.sticker_id=? AND s.source_key=?`).get(userId, stickerId, "single:" + userId);
      return { set: null, single: { id: stickerId, installed: !!mine } };
    }
    const items = sql(`SELECT s.id,s.emoji,s.format,s.width,s.height FROM sticker_set_items i
      JOIN stickers s ON s.id=i.sticker_id WHERE i.set_id=? ORDER BY i.id`).all(set.id).map(row => ({ ...row }));
    return { set: { id: set.id, title: set.title, count: items.length }, installed: !!set.installed, items };
  }
  function addSet(userId, setId) {
    const cleanupKeys = new Set();
    transaction(() => {
      const set = sql("SELECT id FROM sticker_sets WHERE id=? AND source_key NOT LIKE 'single:%'").get(setId);
      const seen = set && sql(`SELECT 1 FROM sticker_set_items i JOIN message_stickers ms ON ms.sticker_id=i.sticker_id
        JOIN messages m ON m.id=ms.message_id JOIN members u ON u.chat_id=m.chat_id WHERE i.set_id=? AND u.user_id=? LIMIT 1`).get(setId, userId);
      if (!set || !seen) throw new StickerError("Набор недоступен.", "sticker_not_found");
      sql(`INSERT OR IGNORE INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,?,
        (SELECT COALESCE(MAX(position),0)+1 FROM user_sticker_sets WHERE user_id=?))`).run(userId, setId, Date.now(), userId);
      trimLibrary(userId, setId, cleanupKeys);
    });
    for (const key of cleanupKeys) {
      if (sql("SELECT 1 FROM stickers WHERE storage_key=?").get(key)) continue;
      try { unlinkSync(path.join(root, key)); } catch {}
    }
    return manageSets(userId);
  }
  // удаляет стикеры, которых нет ни в одном наборе и ни в одном сообщении; файлы удаляются после транзакции
  function dropOrphans(cleanupKeys) {
    const orphaned = sql(`SELECT id,storage_key FROM stickers s
      WHERE NOT EXISTS (SELECT 1 FROM sticker_set_items i WHERE i.sticker_id=s.id)
        AND NOT EXISTS (SELECT 1 FROM message_stickers m WHERE m.sticker_id=s.id)`).all();
    for (const item of orphaned) { cleanupKeys.add(item.storage_key); sql("DELETE FROM stickers WHERE id=?").run(item.id); }
  }
  function unlinkKeys(keys) {
    for (const key of keys) {
      if (sql("SELECT 1 FROM stickers WHERE storage_key=?").get(key)) continue;
      try { unlinkSync(path.join(root, key)); } catch {}
    }
  }
  function canSee(userId, stickerId) {
    return !!(sql(libraryAccess).get(stickerId, userId) || sql(messageAccess).get(stickerId, userId));
  }
  // «Отдельные стикеры» — личный набор из стикеров, добавленных по одному (как при импорте из Telegram)
  function addSingle(userId, stickerId) {
    transaction(() => {
      if (!canSee(userId, stickerId)) throw new StickerError("Стикер недоступен.", "sticker_not_found");
      const set = sql(`INSERT INTO sticker_sets (source_key,title,sticker_type) VALUES (?,?,'regular')
        ON CONFLICT(source_key) DO UPDATE SET title=excluded.title RETURNING id`).get("single:" + userId, "Отдельные стикеры");
      sql("INSERT OR IGNORE INTO sticker_set_items (set_id,sticker_id) VALUES (?,?)").run(set.id, stickerId);
      sql(`INSERT OR IGNORE INTO user_sticker_sets (user_id,set_id,added_at,position) VALUES (?,?,?,
        (SELECT COALESCE(MAX(position),0)+1 FROM user_sticker_sets WHERE user_id=?))`).run(userId, set.id, Date.now(), userId);
    });
    return manageSets(userId);
  }
  function removeSingle(userId, stickerId) {
    const keys = new Set();
    transaction(() => {
      const set = sql("SELECT id FROM sticker_sets WHERE source_key=?").get("single:" + userId);
      if (!set || !sql("DELETE FROM sticker_set_items WHERE set_id=? AND sticker_id=?").run(set.id, stickerId).changes)
        throw new StickerError("Стикер не найден.", "sticker_not_found");
      if (!sql("SELECT 1 FROM sticker_set_items WHERE set_id=?").get(set.id)) {
        sql("DELETE FROM user_sticker_sets WHERE user_id=? AND set_id=?").run(userId, set.id);
        sql("DELETE FROM sticker_sets WHERE id=?").run(set.id);
      }
      dropOrphans(keys);
    });
    unlinkKeys(keys);
    return manageSets(userId);
  }
  function listItems(userId, setId, after) {
    return page(sql(`SELECT s.id,i.id AS cursor,s.emoji,s.format,s.width,s.height FROM user_sticker_sets u
      JOIN sticker_set_items i ON i.set_id=u.set_id JOIN stickers s ON s.id=i.sticker_id
      WHERE u.user_id=? AND u.set_id=? AND i.id>? ORDER BY i.id LIMIT ?`).all(userId, setId, after, PAGE + 1));
  }
  function forMessage(id) {
    return sql(`SELECT s.id,s.emoji,s.format,s.width,s.height FROM message_stickers m
      JOIN stickers s ON s.id=m.sticker_id WHERE m.message_id=?`).get(id);
  }
  function attach(id, stickerId) {
    sql("INSERT INTO message_stickers (message_id,sticker_id) VALUES (?,?)").run(id, stickerId);
  }
  function forward(fromId, toId) {
    sql("INSERT INTO message_stickers SELECT ?,sticker_id FROM message_stickers WHERE message_id=?").run(toId, fromId);
  }
  async function handleMedia(req, res, url) {
    const match = /^\/media\/sticker\/(\d+)$/.exec(url.pathname);
    if (!match) return false;
    const origin = req.headers.origin;
    const local = !req.headers["cf-connecting-ip"] && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin || "");
    const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", Vary: "Origin" };
    const end = status => { res.writeHead(status, headers).end(); return true; };
    if (origin && !allowedOrigins.includes(origin) && !local) return end(403);
    if (origin) Object.assign(headers, { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization" });
    if (req.method === "OPTIONS") return end(204);
    if (req.method !== "GET") return end(405);
    const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || "");
    const user = bearer && resolveSession(bearer[1]);
    if (!user) return end(401);
    if (!root) return end(503);
    const id = Number(match[1]);
    if (!Number.isSafeInteger(id) ||
        (!sql(libraryAccess).get(id, user.id) && !sql(messageAccess).get(id, user.id) && !sql(packAccess).get(id, user.id))) return end(404);
    const file = sql("SELECT storage_key,format FROM stickers WHERE id=?").get(id);
    if (!file || !/^[0-9a-f]{64}\.(png|webp|webm|tgs)$/.test(file.storage_key)) return end(404);
    const bytes = await fs.readFile(path.join(root, file.storage_key)).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!bytes) return end(404);
    // номер стикера не переиспользуется, а содержимое не меняется: браузер хранит файл у себя (только личный кэш)
    res.writeHead(200, { ...headers, "Cache-Control": "private, max-age=604800, immutable", "Content-Type": MIME[file.format], "Content-Length": bytes.length }).end(bytes);
    return true;
  }

  return {
    beginLink, authorizeLink, completeLink, revoke, offer, enqueue, claim, importJob, fail, prune, recover,
    linked: userId => !!sql("SELECT 1 FROM telegram_bot_links WHERE user_id=?").get(userId),
    isTelegramLinked: telegramId => !!sql("SELECT 1 FROM telegram_bot_links WHERE telegram_id=?").get(String(telegramId)),
    listSets, listItems, manageSets, recent, moveSet, removeSet, packFor, addSet, addSingle, removeSingle, forMessage, attach, forward, handleMedia,
    canSend: (userId, id) => !!sql(libraryAccess).get(id, userId)
  };
}

module.exports = { createStickerStore, installStickerSchema, StickerError, MAX_FILE };
