# AVORERXM

Мессенджер в браузере в стиле терминала avorerx.ru. Всё управление идёт командами, вход тоже:
набери `login`, потом логин и пароль (пароль на экране скрыт).

- `docs/` — сайт (GitHub Pages)
- `server/` — сервер Node.js и база SQLite (работают на твоём ПК)

База лежит в `server/data/` и в Git не попадает. Не загружай эту папку на GitHub вручную.

## 1. Запуск на ПК

Нужен Node.js 22.13 или новее. SQLite встроен в Node, отдельно ставить не надо.

    cd server
    npm install
    npm run user -- add avorer
    npm run user -- add friend
    npm start

Открой http://localhost:3000. Это уже рабочий мессенджер. Для проверки переписки
зайди вторым пользователем в режиме инкогнито.

## 2. Пользователи (регистрации на сайте нет)

    npm run user -- add <login>      создать
    npm run user -- list             список
    npm run user -- passwd <login>   сбросить пароль
    npm run user -- del <login>      удалить (вместе с личными диалогами)

Логин: 3–24 символа, латиница, цифры, `.`, `_`, `-`. Регистр не важен. Пароль: от 8 символов.
Сам пользователь меняет их командами `rename` и `passwd`.

## 3. Cloudflare Tunnel

Быстрая проверка без настройки домена:

    cloudflared tunnel --url http://localhost:3000

Появится адрес вида `https://слова.trycloudflare.com`. В `docs/js/config.js` впиши
`wss://слова.trycloudflare.com/ws`. После перезапуска туннеля адрес меняется.

Постоянный адрес (домен avorerx.ru должен обслуживаться DNS Cloudflare):

    cloudflared tunnel login
    cloudflared tunnel create avorerxm
    cloudflared tunnel route dns avorerxm xm-api.avorerx.ru
    cloudflared tunnel run --url http://localhost:3000 avorerxm

Этот адрес уже вписан в `docs/js/config.js`.
Перед переносом DNS домена в Cloudflare проверь, что перенеслись все записи, иначе визитка может перестать открываться.

## 4. GitHub Pages

1. Создай репозиторий `AVORERXM` и загрузи в него содержимое этой папки.
2. Settings → Pages → Deploy from a branch → `main`, папка `/docs`.
3. Желательно задать там же Custom domain `xm.avorerx.ru`, а в DNS добавить
   CNAME `xm` → `avorer.github.io`. Включи Enforce HTTPS.

Свой поддомен лучше, чем `avorer.github.io/AVORERXM`: у всех проектов на `avorer.github.io`
общее хранилище браузера, и их скрипты могли бы прочитать ключ твоего сеанса.

## 5. Разрешённые адреса сайта

Сервер принимает подключения только с адресов из списка. По умолчанию это
`https://xm.avorerx.ru` и `https://avorer.github.io`. Чтобы изменить список, скопируй
`server/config.example.json` в `server/config.json`, поправь и перезапусти сервер.
Адрес пишется без пути и без `/` в конце. Если останешься на своём поддомене,
убери `https://avorer.github.io` из списка.

## Команды

| Команда | Что делает |
|---|---|
| help | список команд |
| login, logout, exit | вход, выход из аккаунта, завершение сессии |
| whoami | о текущем пользователе |
| users, find <login> | список и поиск пользователей |
| chat <login> | личный диалог |
| groups | мои группы |
| group create <name> / open <name> | создать / открыть группу |
| group invite <login> / members / leave | пригласить, участники, выйти |
| send <message> | отправить в открытый чат |
| history, close | ранние сообщения, закрыть чат |
| rename, passwd | сменить логин, пароль |
| music, theme, fullscreen, clear | музыка, тема, полный экран, очистка |

## Как это устроено

- Мессенджер работает, пока включён ПК и запущены `npm start` и туннель.
- Пароли хранятся только в виде хешей scrypt. Сеанс живёт 30 дней.
- Сообщения лежат в базе без шифрования: владелец ПК может их прочитать. Это не сквозное шифрование.
- После 5 неверных паролей к одному логину с одного IP вход блокируется на 5 минут.
- Новый участник группы видит всю её историю. Пригласить может любой участник.
- Названия групп уникальны на весь сервер. Опустевшая группа удаляется.
- Для резервной копии останови сервер и скопируй папку `server/data/`.
- Тесты: `npm test`.
