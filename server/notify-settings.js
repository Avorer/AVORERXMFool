// Настройки уведомлений аккаунта: общий выключатель, категории «Личные чаты» и «Группы», исключения по чатам,
// показ имени и текста. Хранятся на сервере, потому что пуши отправляет сервер и решать, слать ли их, должен он.
const CATEGORY_BY_TYPE = { dm: "dm", group: "group" };
const PREVIEW_MAX = 120;

const DEFAULTS = Object.freeze({ enabled: true, dm: true, groups: true, showName: true, showText: false });

function createNotifySettings(db) {
  const sql = text => db.prepare(text);

  function get(userId) {
    const row = sql("SELECT enabled, dm_enabled, group_enabled, show_name, show_text FROM notify_settings WHERE user_id = ?").get(userId);
    if (!row) return { ...DEFAULTS };
    return {
      enabled: !!row.enabled, dm: !!row.dm_enabled, groups: !!row.group_enabled,
      showName: !!row.show_name, showText: !!row.show_text
    };
  }

  // patch: любые из enabled, dm, groups, showName, showText (только boolean); остальные поля игнорируются
  function set(userId, patch) {
    const next = get(userId);
    for (const key of Object.keys(DEFAULTS)) {
      if (patch && typeof patch[key] === "boolean") next[key] = patch[key];
    }
    sql(`INSERT INTO notify_settings (user_id, enabled, dm_enabled, group_enabled, show_name, show_text, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET enabled = excluded.enabled, dm_enabled = excluded.dm_enabled,
           group_enabled = excluded.group_enabled, show_name = excluded.show_name, show_text = excluded.show_text,
           updated_at = excluded.updated_at`)
      .run(userId, +next.enabled, +next.dm, +next.groups, +next.showName, +next.showText, Date.now());
    return next;
  }

  // mode: "on" — уведомления из этого чата приходят всегда, "off" — никогда, null — как у категории
  function setException(userId, chatId, mode) {
    if (mode === null || mode === undefined) {
      sql("DELETE FROM notify_exceptions WHERE user_id = ? AND chat_id = ?").run(userId, chatId);
      return;
    }
    if (mode !== "on" && mode !== "off") throw new Error("Некорректный режим уведомлений.");
    sql(`INSERT INTO notify_exceptions (user_id, chat_id, mode, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(user_id, chat_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`)
      .run(userId, chatId, mode, Date.now());
  }

  // исключения пользователя с типом чата; чаты, из которых он вышел, сразу вычищаются
  function exceptions(userId) {
    sql(`DELETE FROM notify_exceptions WHERE user_id = ? AND chat_id NOT IN
         (SELECT chat_id FROM members WHERE user_id = ?)`).run(userId, userId);
    return sql(`SELECT e.chat_id AS chatId, e.mode, c.type FROM notify_exceptions e
                JOIN chats c ON c.id = e.chat_id WHERE e.user_id = ? ORDER BY e.updated_at DESC`).all(userId);
  }

  // Возвращает настройки получателя, если пуш по этому чату нужен, иначе null.
  function allow(userId, chatId, chatType) {
    const settings = get(userId);
    if (!settings.enabled) return null;
    const category = CATEGORY_BY_TYPE[chatType];
    if (!category) return settings;
    const exception = sql("SELECT mode FROM notify_exceptions WHERE user_id = ? AND chat_id = ?").get(userId, chatId);
    const on = exception ? exception.mode === "on" : (category === "dm" ? settings.dm : settings.groups);
    return on ? settings : null;
  }

  return { get, set, setException, exceptions, allow };
}

// Короткий текст для предпросмотра в уведомлении (только если пользователь включил «Текст»).
function previewOf(message) {
  if (!message) return "";
  const text = typeof message.text === "string" ? message.text.replace(/\s+/g, " ").trim() : "";
  if (text) return Array.from(text).slice(0, PREVIEW_MAX).join("");
  if (message.sticker) return "Стикер";
  const media = Array.isArray(message.attachments) && message.attachments[0];
  if (media && media.mediaType === "file" && /^voice_\d+\.[a-z0-9]+$/i.test(String(media.name || ""))) return "Голосовое сообщение";   // гс — файл с именем voice_<секунды>.<расширение>
  if (media) return media.mediaType === "video" ? "Видео" : (media.mediaType === "file" ? "Файл" : "Фото");
  return "";
}

module.exports = { createNotifySettings, previewOf, DEFAULTS };
