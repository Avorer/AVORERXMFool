// Файлы и документы в сообщениях: любые расширения (приложения, архивы, документы, исходники и т. д.).
// Сервер ничего не запускает и не открывает: файл хранится как есть и всегда отдаётся как вложение (скачивание).
const path = require("node:path");

const FILE_MAX = 100 * 1024 * 1024;

// Расширение -> MIME. Типы, которые браузер мог бы показать или выполнить (html, svg, js, xml …), отдаются как application/octet-stream.
const MIME = {
  // документы
  pdf: "application/pdf", doc: "application/msword", dot: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet", odp: "application/vnd.oasis.opendocument.presentation",
  rtf: "application/rtf", txt: "text/plain", md: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", log: "text/plain",
  epub: "application/epub+zip", fb2: "application/x-fictionbook+xml", djvu: "image/vnd.djvu", mobi: "application/x-mobipocket-ebook",
  json: "application/json", yaml: "text/plain", yml: "text/plain", ini: "text/plain", conf: "text/plain", cfg: "text/plain", tex: "application/x-tex",
  // архивы и образы дисков
  zip: "application/zip", rar: "application/vnd.rar", "7z": "application/x-7z-compressed", tar: "application/x-tar",
  gz: "application/gzip", tgz: "application/gzip", bz2: "application/x-bzip2", xz: "application/x-xz", zst: "application/zstd",
  iso: "application/x-iso9660-image", img: "application/octet-stream", cab: "application/vnd.ms-cab-compressed",
  // Windows
  exe: "application/vnd.microsoft.portable-executable", msi: "application/x-msi", msix: "application/octet-stream", appx: "application/octet-stream",
  dll: "application/octet-stream", bat: "application/octet-stream", cmd: "application/octet-stream", ps1: "application/octet-stream",
  vbs: "application/octet-stream", reg: "application/octet-stream", lnk: "application/octet-stream",
  // Android
  apk: "application/vnd.android.package-archive", aab: "application/octet-stream", xapk: "application/octet-stream", apks: "application/octet-stream",
  // Linux
  deb: "application/vnd.debian.binary-package", rpm: "application/x-rpm", appimage: "application/octet-stream", sh: "application/x-sh",
  run: "application/octet-stream", bin: "application/octet-stream", snap: "application/octet-stream", flatpak: "application/octet-stream",
  // macOS и iOS
  dmg: "application/x-apple-diskimage", pkg: "application/octet-stream", ipa: "application/octet-stream", command: "application/octet-stream",
  // Java и разработка
  jar: "application/java-archive", war: "application/java-archive",
  py: "text/plain", ts: "text/plain", php: "application/octet-stream", c: "text/plain", cpp: "text/plain", h: "text/plain", cs: "text/plain",
  java: "text/plain", kt: "text/plain", go: "text/plain", rs: "text/plain", rb: "text/plain", sql: "text/plain", css: "text/plain",
  // аудио
  mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", flac: "audio/flac", m4a: "audio/mp4", aac: "audio/aac", opus: "audio/ogg", wma: "audio/x-ms-wma", mid: "audio/midi",
  // видео и изображения, отправленные как файл
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", avi: "video/x-msvideo", mkv: "video/x-matroska", wmv: "video/x-ms-wmv", flv: "video/x-flv", "3gp": "video/3gpp",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff",
  heic: "image/heic", ico: "image/x-icon", psd: "image/vnd.adobe.photoshop", ai: "application/postscript", dng: "image/x-adobe-dng", cr2: "image/x-canon-cr2", nef: "image/x-nikon-nef",
  // шрифты, чертежи, 3D, базы, сертификаты, торренты
  ttf: "font/ttf", otf: "font/otf", woff: "font/woff", woff2: "font/woff2",
  dwg: "image/vnd.dwg", dxf: "image/vnd.dxf", stl: "model/stl", obj: "text/plain", fbx: "application/octet-stream", blend: "application/octet-stream",
  db: "application/octet-stream", sqlite: "application/vnd.sqlite3", bak: "application/octet-stream",
  pem: "text/plain", crt: "application/x-x509-ca-cert", cer: "application/x-x509-ca-cert", pfx: "application/x-pkcs12", torrent: "application/x-bittorrent"
};
// Формат известен серверу, но всё равно отдаётся без показа в браузере: html, svg, xml, js
const OPAQUE = new Set(["html", "htm", "xhtml", "svg", "xml", "js", "mjs"]);

// Безопасное имя: без путей и управляющих символов, не длиннее 120 знаков (расширение сохраняется)
function cleanName(raw) {
  let name = typeof raw === "string" ? raw.normalize("NFC") : "";
  name = name.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, "").replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  if (name.length > 120) {
    const ext = path.extname(name).slice(0, 13);
    name = Array.from(name.slice(0, name.length - ext.length)).slice(0, 120 - ext.length).join("") + ext;
  }
  return name || "file";
}
function extensionOf(name) {
  const ext = path.extname(name).slice(1).toLowerCase();
  return /^[a-z0-9]{1,12}$/.test(ext) ? ext : "";
}
function mimeOf(name) {
  const ext = extensionOf(name);
  return !ext || OPAQUE.has(ext) ? "application/octet-stream" : (MIME[ext] || "application/octet-stream");
}
// Content-Disposition: имя ASCII для старых клиентов и UTF-8 по RFC 5987
function dispositionOf(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return "attachment; filename=\"" + ascii + "\"; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

module.exports = { FILE_MAX, MIME, cleanName, extensionOf, mimeOf, dispositionOf };
