# AVORERXM — мой сервер

Это мой рабочий репозиторий **backend** мессенджера AVORERXM. README предназначен только для обслуживания моего действующего сервера — это не инструкция по развёртыванию проекта на чужих компьютерах.

## Что где находится

- `server/server.js` — WebSocket/API, авторизация, чаты, группы, присутствие и операции аккаунта.
- `server/db.js` — SQLite, схема БД и миграции.
- `server/email.js` — отправка писем через Resend.
- `server/admin.js` — локальное управление аккаунтами.
- `server/server.test.js` — автоматические тесты backend.
- `server/package.json` — команды запуска и тестирования.
- `server/data/avorerxm.db` — рабочая база пользователей, переписок и других данных. **В GitHub не загружается.**
- `server/config.json` — рабочая конфигурация сервера. **В GitHub не загружается.**
- `/etc/avorerxm.env` — секреты `RESEND_API_KEY` и `EMAIL_CODE_SECRET`. Файл доступен root, его содержимое нельзя публиковать или копировать в репозиторий.
- `/etc/systemd/system/avorerxm.service.d/resend.conf` — подключает файл с переменными окружения к службе backend.

Фронтенд находится отдельно: [Avorer/AVORERXML](https://github.com/Avorer/AVORERXML). Его сайт — https://xm.avorerxml.ru. Backend доступен через https://xm-api.avorerxml.ru, WebSocket-путь — `/ws`.

## Мой действующий сервер

- ОС: Debian GNU/Linux 13 (Trixie), версия Debian 13.7.
- Архитектура: amd64 (x86_64).
- Ядро Linux на момент проверки: 6.12.107+deb13-amd64.
- Локальная копия backend: `~/avorerxmfool`.
- Рабочая папка Node.js: `~/avorerxmfool/server`.
- Локальный порт: `3000`.
- Служба backend: `avorerxm.service`.
- Служба Cloudflare Tunnel: `cloudflared-avorerxm.service`.
- Публичный API: `https://xm-api.avorerxml.ru`.

Сервер работает через Cloudflare Tunnel. Белый IP для этой схемы не требуется. Для обычного обновления фронтенда перезапускать backend не нужно.

## Проверка и обслуживание

Все команды ниже выполняю на своём серверном ПК.

### Проверить backend

```bash
sudo systemctl status avorerxm.service --no-pager
sudo journalctl -u avorerxm.service -n 100 --no-pager
```

### Проверить туннель

```bash
sudo systemctl status cloudflared-avorerxm.service --no-pager
sudo journalctl -u cloudflared-avorerxm.service -n 50 --no-pager
```

### Проверить код перед публикацией

```bash
cd ~/avorerxmfool/server
node --check server.js
npm test
```

### Обновить backend после изменений в GitHub

Сначала проверить локальные изменения. Не выполнять `pull` вслепую: в рабочей копии могут быть мои незакоммиченные правки или резервные файлы.

```bash
cd ~/avorerxmfool
git status -sb
git fetch origin
git status -sb
```

Только если локальные изменения проверены и обновление можно безопасно применить:

```bash
git pull --ff-only origin main
cd server
npm test
```

После успешных тестов применить новый код перезапуском backend:

```bash
sudo systemctl restart avorerxm.service
sudo systemctl status avorerxm.service --no-pager
sudo journalctl -u avorerxm.service -n 40 --no-pager
```

Перезапускать службу нужно после обновления кода backend, а не после изменения фронтенда. Не перезапускать и не менять службы, DNS или туннель без необходимости.

### Управление аккаунтами

Команды выполняются из папки `server`. Пароль вводится интерактивно и не должен передаваться прямо в командной строке.

```bash
cd ~/avorerxmfool/server
npm run user -- list
npm run user -- add <логин>
npm run user -- passwd <логин>
npm run user -- del <логин>
```

`del` удаляет аккаунт и его личные диалоги. Перед удалением убедиться, что это действительно нужно.

## Резервные копии

Резервные копии хранятся **на отдельном физическом HDD**, смонтированном в `/mnt/avorerxm-backups`. Системный диск и диск с резервными копиями раздельные.

Структура каталога:

- `/mnt/avorerxm-backups/database/` — резервные копии SQLite-базы.
- `/mnt/avorerxm-backups/full-server/` — полные копии серверных файлов.
- `/mnt/avorerxm-backups/logs/` — журналы выполнения резервного копирования.

Настроенное расписание:
- полная копия сервера — ежедневно в **03:00**;
- копия базы данных — ежедневно в **09:00** и **21:00**.

Проверить, что отдельный диск действительно подключён, и посмотреть резервные копии:

```bash
findmnt /mnt/avorerxm-backups
lsblk -f
du -h --max-depth=2 /mnt/avorerxm-backups
find /mnt/avorerxm-backups -maxdepth 2 -type f -printf '%TY-%Tm-%Td %TH:%TM  %s bytes  %p\\n' | sort
```

Если `findmnt` не показывает точку монтирования, **не копировать файлы в этот каталог**: иначе они могут попасть на системный диск вместо отдельного HDD. Не удалять старые копии, пока не проверено, что более новые резервные копии существуют и читаются.

Перед рискованными изменениями базы делать отдельную проверенную копию. Не восстанавливать базу поверх рабочей без остановки backend и проверки выбранного файла.

## Важные особенности AVORERXM

- Новые аккаунты создаются после подтверждения email.
- Старые аккаунты без привязанной почты продолжают входить по логину и паролю; почту можно привязать позднее в настройках.
- Восстановление пароля по email доступно после подтверждения адреса.
- Письма отправляются через Resend от `AVORERXML <noreply@avorerxml.ru>`.
- Пароли пользователей хранятся в виде хешей scrypt.
- Переменные окружения и ключи Resend не хранить в GitHub, README, логах или командах, которые выводят их значения.
- Переписка хранится в SQLite без сквозного шифрования. Не считать содержимое базы зашифрованным от администратора сервера.

## Что нельзя отправлять в GitHub

Не добавлять в коммиты:

- `server/data/` и файлы базы данных;
- `server/config.json`;
- `/etc/avorerxm.env` и любые ключи/токены;
- резервные копии `*.before-*` и каталоги резервного копирования.

В репозитории есть `server/config.example.json` — это старый шаблон. В нём могут оставаться прежние домены; **не копировать его поверх действующего `server/config.json`** без отдельной проверки.

Для Git использовать точечное добавление нужных файлов, а не бездумное `git add -A`. Перед каждым коммитом проверять:

```bash
cd ~/avorerxmfool
git status -sb
git diff --check
git diff --cached --stat
```
