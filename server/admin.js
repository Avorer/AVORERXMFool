// Управление пользователями. Запускается только на твоём ПК:
//   node admin.js add <login> | passwd <login> | del <login> | list
const readline = require("node:readline");
const crypto = require("node:crypto");
const {
  openDb, ensureUserSystemChats, hashPassword, cleanLogin,
  validPassword, LOGIN_RE, PASSWORD_MIN
} = require("./db");

// пароль спрашиваем скрытно, чтобы он не остался в истории консоли
function makeAsker() {
  if (!process.stdin.isTTY) { // пароль передан через конвейер: по строке на вопрос
    const lines = require("node:fs").readFileSync(0, "utf8").split(/\r?\n/);
    return { ask: async () => lines.shift() || "", close() {} };
  }
  let muted = false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const write = rl._writeToOutput.bind(rl);
  rl._writeToOutput = text => { if (!muted) write(text); };
  return {
    ask: question => new Promise(done => {
      muted = false;
      rl.question(question, answer => { muted = false; process.stdout.write("\n"); done(answer); });
      muted = true;
    }),
    close: () => rl.close()
  };
}

async function askNewPassword() {
  const asker = makeAsker();
  try {
    const first = await asker.ask("Пароль: ");
    const second = await asker.ask("Ещё раз: ");
    if (first !== second) throw new Error("Пароли не совпадают.");
    if (!validPassword(first)) throw new Error("Пароль: от " + PASSWORD_MIN + " до 128 символов.");
    return first;
  } finally { asker.close(); }
}

async function main() {
  const [action, rawLogin, ...extraArgs] = process.argv.slice(2);
  const db = openDb();
  const login = cleanLogin(rawLogin);
  const find = () => {
    const user = db.prepare("SELECT id FROM users WHERE login = ?").get(login);
    if (!user) throw new Error("Нет такого пользователя: " + login);
    return user;
  };

  if (action === "channel-post") {
    const text = [rawLogin, ...extraArgs].filter(Boolean).join(" ").trim();
    if (!text) throw new Error("Укажи текст новости.");
    if (text.length > 2000) throw new Error("Новость длиннее 2000 символов.");
    const channel = db.prepare(`SELECT c.id FROM chats c
      JOIN system_chats sc ON sc.chat_id = c.id WHERE sc.kind = 'info'`).get();
    if (!channel) throw new Error("Информационный канал не найден.");
    db.prepare("INSERT INTO messages (chat_id, sender_id, text, created_at) VALUES (?, NULL, ?, ?)")
      .run(channel.id, text, Date.now());
    console.log("Новость опубликована в Информационном канале.");
  } else if (action === "list") {
    const users = db.prepare("SELECT login FROM users ORDER BY login").all();
    console.log(users.length ? users.map(u => u.login).join("\n") : "Пользователей пока нет.");
  } else if (action === "ai-create") {
    const aiLogin = "axmlai";
    const existing = db.prepare("SELECT id, account_type FROM users WHERE login = ?").get(aiLogin);
    if (existing) throw new Error("Логин axmlai уже существует. Существующую учётную запись автоматически менять нельзя.");
    const passwordHash = await hashPassword(crypto.randomBytes(48).toString("base64url"));
    const token = crypto.randomBytes(32).toString("base64url");
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("INSERT INTO users (login, password, created_at, account_type) VALUES (?, ?, ?, 'ai')")
        .run(aiLogin, passwordHash, Date.now());
      db.prepare("INSERT INTO ai_bridge_tokens (user_id, token_hash, created_at) VALUES (?, ?, ?)")
        .run(Number(result.lastInsertRowid), crypto.createHash("sha256").update(token).digest("hex"), Date.now());
      const users = db.prepare("SELECT id FROM users WHERE account_type != 'ai' ORDER BY id").all();
      for (const user of users) ensureUserSystemChats(db, user.id);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    console.log("ИИ-аккаунт axmlai создан. Он не добавлен в Инфо и Избранное.");
    console.log("Токен моста (сохрани его; повторно он не показывается):");
    console.log(token);
  } else if (action === "ai-token-rotate") {
    const bot = db.prepare("SELECT id FROM users WHERE login = 'axmlai' AND account_type = 'ai'").get();
    if (!bot) throw new Error("ИИ-аккаунт axmlai не найден.");
    const token = crypto.randomBytes(32).toString("base64url");
    db.prepare(`INSERT INTO ai_bridge_tokens (user_id, token_hash, created_at, revoked_at)
      VALUES (?, ?, ?, NULL)
      ON CONFLICT(user_id) DO UPDATE SET token_hash = excluded.token_hash,
        created_at = excluded.created_at, revoked_at = NULL`)
      .run(bot.id, crypto.createHash("sha256").update(token).digest("hex"), Date.now());
    console.log("Новый токен моста axmlai создан. Предыдущий токен больше не действует.");
    console.log("Сохрани токен; повторно он не показывается:");
    console.log(token);
  } else if (action === "ai-token-revoke") {
    const bot = db.prepare("SELECT id FROM users WHERE login = 'axmlai' AND account_type = 'ai'").get();
    if (!bot) throw new Error("ИИ-аккаунт axmlai не найден.");
    db.prepare("UPDATE ai_bridge_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
      .run(Date.now(), bot.id);
    console.log("Токен моста axmlai отозван.");
  } else if (action === "add") {
    if (!LOGIN_RE.test(login)) throw new Error("Логин: 3–24 символа, латиница, цифры, точка, _ или -.");
    if (db.prepare("SELECT 1 FROM users WHERE login = ?").get(login)) throw new Error("Такой логин уже есть.");
    const hash = await hashPassword(await askNewPassword());
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = db.prepare("INSERT INTO users (login, password, created_at) VALUES (?, ?, ?)")
        .run(login, hash, Date.now());
      ensureUserSystemChats(db, Number(result.lastInsertRowid));
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    console.log("Пользователь " + login + " создан.");
  } else if (action === "passwd") {
    const user = find();
    const hash = await hashPassword(await askNewPassword());
    db.prepare("UPDATE users SET password = ? WHERE id = ?").run(hash, user.id);
    db.prepare("DELETE FROM sessions WHERE user_id = ?").run(user.id);
    console.log("Пароль изменён, все сеансы " + login + " завершены.");
  } else if (action === "del") {
    const user = find();
    // личные диалоги удаляются, сообщения в группах остаются с пометкой «удалён»
    db.prepare("DELETE FROM chats WHERE type = 'dm' AND id IN (SELECT chat_id FROM members WHERE user_id = ?)").run(user.id);
    db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
    db.exec("DELETE FROM chats WHERE type = 'group' AND id NOT IN (SELECT chat_id FROM members) AND id NOT IN (SELECT chat_id FROM system_chats)");
    console.log("Пользователь " + login + " удалён.");
  } else {
    console.log("Команды: node admin.js add <login> | passwd <login> | del <login> | list | channel-post \"Текст новости\"");
  }
  db.close();
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
