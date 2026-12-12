// HTTP-мост для локального ИИ. Токен хранится только в виде SHA-256.
const crypto = require("node:crypto");

function createAiBridgeHandler({ db, onReply }) {
  const sql = text => db.prepare(text);
  const sha = value => crypto.createHash("sha256").update(value).digest("hex");
  const reply = (res, status, value) => {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(value === null ? "" : JSON.stringify(value));
  };

  // Мост считается «в сети», пока опрашивает /ai/next: во время пауз из-за лимитов и ошибок OpenRouter (60 с и больше) опросов нет
  const ONLINE_MS = 45 * 1000;
  let lastPollAt = 0;

  function authenticate(req) {
    const header = String(req.headers.authorization || "");
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header);
    if (!match) return null;
    return sql(`SELECT u.id, u.login FROM ai_bridge_tokens t
      JOIN users u ON u.id = t.user_id
      WHERE t.token_hash = ? AND t.revoked_at IS NULL AND u.account_type = 'ai'`)
      .get(sha(match[1])) || null;
  }

  function readJson(req, limit = 128 * 1024) {
    return new Promise((resolve, reject) => {
      let body = "", size = 0, tooLarge = false;
      req.on("data", chunk => {
        size += chunk.length;
        if (size > limit) { tooLarge = true; return; }
        if (!tooLarge) body += chunk.toString("utf8");
      });
      req.on("end", () => {
        if (tooLarge) { reject(new Error("body_too_large")); return; }
        try { resolve(JSON.parse(body || "{}")); }
        catch (_) { reject(new Error("invalid_json")); }
      });
      req.on("error", reject);
    });
  }

  async function handle(req, res, url) {
    if (!["/ai/next", "/ai/reply"].includes(url.pathname)) return false;
    const bridge = authenticate(req);
    if (!bridge) { reply(res, 401, { ok: false, error: "unauthorized" }); return true; }

    if (url.pathname === "/ai/next" && req.method === "GET") {
      const now = Date.now();
      lastPollAt = now;
      let job;
      db.exec("BEGIN IMMEDIATE");
      try {
        sql("UPDATE ai_jobs SET status = 'pending', claimed_at = NULL, lease_until = NULL WHERE status = 'processing' AND lease_until < ?")
          .run(now);
        job = sql(`SELECT j.id, j.chat_id AS chatId, j.user_id AS userId
          FROM ai_jobs j
          JOIN members bot_member ON bot_member.chat_id = j.chat_id AND bot_member.user_id = ?
          JOIN members user_member ON user_member.chat_id = j.chat_id AND user_member.user_id = j.user_id
          WHERE j.status = 'pending'
          ORDER BY j.created_at, j.id LIMIT 1`).get(bridge.id);
        if (job) {
          sql("UPDATE ai_jobs SET status = 'processing', claimed_at = ?, lease_until = ? WHERE id = ? AND status = 'pending'")
            .run(now, now + 15 * 60 * 1000, job.id);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
      if (!job) { reply(res, 200, { job: null }); return true; }
      const history = sql(`SELECT m.text, u.account_type, u.login
        FROM messages m LEFT JOIN users u ON u.id = m.sender_id
        WHERE m.chat_id = ? AND m.id <= (
          SELECT message_id FROM ai_jobs WHERE id = ?
        ) ORDER BY m.id DESC LIMIT 20`).all(job.chatId, job.id).reverse();
      reply(res, 200, { job: {
        id: job.id,
        chatId: job.chatId,
        messages: history.map(row => ({
          role: row.account_type === "ai" ? "assistant" : "user",
          content: row.text
        }))
      }});
      return true;
    }

    if (url.pathname === "/ai/reply" && req.method === "POST") {
      let data;
      try { data = await readJson(req); }
      catch (error) {
        reply(res, error.message === "body_too_large" ? 413 : 400, { ok: false, error: error.message });
        return true;
      }
      if (!Number.isSafeInteger(data.jobId) || data.jobId < 1 ||
          typeof data.text !== "string" || !data.text.trim() || data.text.length > 100000) {
        reply(res, 400, { ok: false, error: "invalid_reply" });
        return true;
      }
      const job = sql(`SELECT id, chat_id AS chatId, user_id AS userId
        FROM ai_jobs WHERE id = ? AND status = 'processing'`).get(data.jobId);
      if (!job || !sql("SELECT 1 FROM members WHERE chat_id = ? AND user_id = ?").get(job.chatId, bridge.id) ||
          !sql("SELECT 1 FROM members WHERE chat_id = ? AND user_id = ?").get(job.chatId, job.userId)) {
        reply(res, 404, { ok: false, error: "job_not_found" });
        return true;
      }
      const now = Date.now();
      let messageId;
      db.exec("BEGIN IMMEDIATE");
      try {
        const current = sql("SELECT id FROM ai_jobs WHERE id = ? AND status = 'processing' AND lease_until >= ?")
          .get(job.id, now);
        if (!current) throw new Error("job_expired");
        messageId = Number(sql("INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, ?, ?, ?)")
          .run(job.chatId, bridge.id, data.text.trim(), now).lastInsertRowid);
        sql("UPDATE ai_jobs SET status = 'done', lease_until = NULL WHERE id = ?").run(job.id);
        sql(`INSERT INTO chat_reads (chat_id, user_id, last_read_message_id) VALUES (?, ?, ?)
          ON CONFLICT(chat_id, user_id) DO UPDATE SET last_read_message_id = MAX(last_read_message_id, excluded.last_read_message_id)`)
          .run(job.chatId, bridge.id, messageId);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        reply(res, error.message === "job_expired" ? 409 : 500, { ok: false, error: error.message });
        return true;
      }
      try { onReply({ chatId: job.chatId, messageId, botId: bridge.id, userId: job.userId }); }
      catch (error) { console.error("Не удалось разослать ответ ИИ:", error); }
      reply(res, 200, { ok: true, messageId });
      return true;
    }

    reply(res, 405, { ok: false, error: "method_not_allowed" });
    return true;
  }

  handle.isOnline = () => Date.now() - lastPollAt < ONLINE_MS;
  // задания, по которым ИИ сейчас «печатает»: ждут очереди или обрабатываются (с живой арендой)
  handle.activeJobs = () => sql(`SELECT j.chat_id AS chatId, j.user_id AS userId, bot.login AS botLogin
    FROM ai_jobs j
    JOIN members bm ON bm.chat_id = j.chat_id
    JOIN users bot ON bot.id = bm.user_id AND bot.account_type = 'ai'
    WHERE j.status = 'pending' OR (j.status = 'processing' AND j.lease_until >= ?)`).all(Date.now());
  return handle;
}

module.exports = { createAiBridgeHandler };
