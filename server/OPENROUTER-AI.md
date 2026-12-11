# AVORERXM — OpenRouter AI Bridge

Мост запускается отдельно от `avorerxm.service` и использует существующую очередь backend:
- `GET /ai/next` — получить задание;
- `POST /ai/reply` с `{"jobId": 123, "text": "..." }` — сохранить ответ.

Backend менять для базового подключения не требуется.

## Параметры

- OpenRouter API: `https://openrouter.ai/api/v1`
- Модель по умолчанию: `nvidia/nemotron-3-ultra-550b-a55b:free`
- Reasoning включён через `extra_body={"reasoning":{"enabled":true}}`.
- Контекст запроса: предыдущий ответ ассистента и последнее сообщение пользователя.
- `reasoning_details` сохраняются в локальном state-файле по chat ID и возвращаются провайдеру с предыдущим ответом, если текст совпадает.

Backend хранит в SQLite только обычный текст сообщений. Reasoning-метаданные хранятся отдельно на сервере моста; при удалении/сбросе state-файла они будут потеряны. Не публиковать state-файл и не включать его в резервные копии общего доступа.

## Обработка лимитов OpenRouter

- При HTTP 429 мост читает `Retry-After`, абсолютное время `X-RateLimit-Reset` и относительную задержку `RateLimit-Reset`, если провайдер их прислал.
- Если заголовков сброса нет или они некорректны, используется пауза 60 секунд.
- Максимальная пауза по умолчанию — 3600 секунд; её можно изменить через `OPENROUTER_429_MAX_WAIT_SECONDS`.
- Во время паузы мост не забирает новые задания. Незавершённое задание возвращается в очередь после истечения аренды backend и будет обработано повторно.
- HTTP 402 означает проблему с балансом/кредитом; мост делает паузу 5 минут и пишет понятное сообщение в журнал.
- HTTP 401/403 означает, что ключ требует проверки; автоматической смены ключа нет.

Мост использует один явно заданный API-ключ. Перебор нескольких ключей одного аккаунта для обхода общей квоты не выполняется. Если нужен резерв, используйте отдельный провайдер/аккаунт с собственной разрешённой квотой и отдельную явно настроенную конфигурацию, соблюдая условия поставщика.

Проверка расчёта пауз без обращения к API:

```bash
python3 -m unittest -v test_openrouter_rate_limit.py
```

## Установка на Debian 13

Выполнить из `~/avorerxmfool` после обновления репозитория:

```bash
cd ~/avorerxmfool/server
sudo apt install python3-venv
python3 -m venv .venv-ai
.venv-ai/bin/pip install -r requirements-ai.txt
sudo install -d -o AVORERXMLserver2 -g AVORERXMLserver2 -m 700 /var/lib/avorerxm-ai
sudo install -o root -g root -m 600 /dev/null /etc/avorerxm-ai.env
sudoedit /etc/avorerxm-ai.env
```

Содержимое `/etc/avorerxm-ai.env`:

```ini
AVORERXM_AI_SERVER=https://xm-api.avorerxml.ru
AVORERXM_AI_TOKEN=ВСТАВИТЬ_ТОКЕН_МОСТА_AXMLAI
OPENROUTER_API_KEY=ВСТАВИТЬ_OPENROUTER_API_KEY
OPENROUTER_MODEL=nvidia/nemotron-3-ultra-550b-a55b:free
OPENROUTER_429_MAX_WAIT_SECONDS=3600
```

Не вставлять реальные ключи в Git, команды shell, сообщения, README или логи. Проверить права:

```bash
sudo chown root:root /etc/avorerxm-ai.env
sudo chmod 600 /etc/avorerxm-ai.env
```

Установить службу:

```bash
sudo install -o root -g root -m 644 avorerxm-ai-bridge.service /etc/systemd/system/avorerxm-ai-bridge.service
sudo systemctl daemon-reload
sudo systemctl enable --now avorerxm-ai-bridge.service
sudo systemctl status avorerxm-ai-bridge.service --no-pager
sudo journalctl -u avorerxm-ai-bridge.service -n 50 --no-pager
```

## Токен AVORERXM

Токен моста AVORERXM — отдельный от OpenRouter API key. Backend принимает его только в `Authorization: Bearer ...`. Команды `ai-create` и `ai-token-rotate` печатают секрет один раз. Не выполнять ротацию, пока не подготовлен новый env-файл: ротация немедленно отзывает прежний токен и остановит действующий мост.

## Ограничения и приватность

- Бесплатные модели и маршруты могут иметь динамические лимиты, доступность и отдельные условия обработки данных. Проверить актуальные условия OpenRouter перед отправкой пользовательской переписки.
- Не отправлять через бесплатный endpoint конфиденциальные данные, пароли, токены или персональные сведения.
- Секреты и state-файл не хранить в GitHub.
