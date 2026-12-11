#!/usr/bin/env python3
"""AVORERXM AI bridge: AVORERXM queue -> OpenRouter Chat Completions."""

import json
import logging
import os
import re
import time
from pathlib import Path
from typing import Any
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

from openai import APIStatusError, OpenAI

from openrouter_rate_limit import retry_delay_seconds

SERVER = os.environ.get("AVORERXM_AI_SERVER", "https://xm-api.avorerxml.ru").rstrip("/")
BRIDGE_TOKEN = os.environ["AVORERXM_AI_TOKEN"].strip()
OPENROUTER_API_KEY = os.environ["OPENROUTER_API_KEY"].strip()
MODEL = os.environ.get("OPENROUTER_MODEL", "nvidia/nemotron-3-ultra-550b-a55b:free")
DEFAULT_FALLBACK_MODELS = (
    "meta/muse-ember-1.1:free",
    "nvidia/nemotron-3.5-lightning:free",
    "recursive/flint-v1.1:free",
    "google/gemma-4-26b-a4b-it:free",
)
_fallback_setting = os.environ.get("OPENROUTER_FALLBACK_MODELS")
FALLBACK_MODELS = tuple(dict.fromkeys(
    model.strip()
    for model in (_fallback_setting.split(",") if _fallback_setting else DEFAULT_FALLBACK_MODELS)
    if model.strip() and model.strip() != MODEL
))
BASE_URL = "https://openrouter.ai/api/v1"
POLL_SECONDS = int(os.environ.get("POLL_SECONDS", "3"))
RATE_LIMIT_MAX_WAIT = int(os.environ.get("OPENROUTER_429_MAX_WAIT_SECONDS", "3600"))
STATE_FILE = Path(os.environ.get("REASONING_STATE_FILE", "/var/lib/avorerxm-ai/reasoning.json"))
SYSTEM_PROMPT = (
    "Ты ИИ-ассистент мессенджера AVORERXM. Отвечай на русском языке, "
    "если пользователь не попросил другой язык. Отвечай естественно, "
    "понятно и по существу. Выполняй запрос полностью. "
    "Формат сообщений: используй только обычный текст. Не используй Markdown, "
    "таблицы, заголовки с решётками, звёздочки или подчёркивания для выделения, "
    "обратные кавычки и горизонтальные линии. Для перечислений используй дефис "
    "и короткие пункты. Разбивай длинный ответ на короткие абзацы."
)

logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(message)s",
)
log = logging.getLogger("avorerxm-ai")

client = OpenAI(
    base_url=BASE_URL,
    api_key=OPENROUTER_API_KEY,
    timeout=300.0,
    max_retries=0,
    default_headers={
        "HTTP-Referer": "https://xm.avorerxml.ru",
        "X-Title": "AVORERXM",
    },
)


def server_request(path: str, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    headers = {
        "Authorization": f"Bearer {BRIDGE_TOKEN}",
        "Accept": "application/json",
        "User-Agent": "AVORERXM-AI-Bridge/1.0",
    }
    data = None
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = Request(
        SERVER + path,
        data=data,
        headers=headers,
        method="POST" if data is not None else "GET",
    )
    with urlopen(request, timeout=30) as response:
        raw = response.read().decode("utf-8")
        return json.loads(raw) if raw else {}


def load_state() -> dict[str, Any]:
    try:
        value = json.loads(STATE_FILE.read_text(encoding="utf-8"))
        return value if isinstance(value, dict) else {}
    except FileNotFoundError:
        return {}
    except (OSError, json.JSONDecodeError):
        log.exception("Не удалось прочитать файл reasoning state; начинаю без сохранённого reasoning")
        return {}


def save_state(state: dict[str, Any]) -> None:
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    temporary = STATE_FILE.with_suffix(".tmp")
    temporary.write_text(json.dumps(state, ensure_ascii=False), encoding="utf-8")
    os.chmod(temporary, 0o600)
    temporary.replace(STATE_FILE)


def select_context(job: dict[str, Any], state: dict[str, Any]) -> list[dict[str, Any]]:
    history = job.get("messages") or []
    clean = []
    for item in history:
        if not isinstance(item, dict):
            continue
        role = item.get("role")
        content = item.get("content")
        if role in ("user", "assistant") and isinstance(content, str) and content.strip():
            clean.append({"role": role, "content": content})

    last_user = next((i for i in range(len(clean) - 1, -1, -1)
                      if clean[i]["role"] == "user"), None)
    if last_user is None:
        raise RuntimeError("В задании нет сообщения пользователя")

    # Передаём модели последние 10 сообщений диалога, включая текущий запрос.
    start = max(0, last_user - 9)
    context = clean[start:last_user + 1]

    # Reasoning относится к последнему ответу ассистента перед текущим запросом.
    if last_user > start and clean[last_user - 1]["role"] == "assistant":
        previous = clean[last_user - 1]
        saved = state.get(str(job.get("chatId")), {})
        if (saved.get("content") == previous["content"]
                and isinstance(saved.get("reasoning_details"), (list, dict))):
            previous["reasoning_details"] = saved["reasoning_details"]
    return context


def _split_table_row(line: str) -> list[str]:
    value = line.strip()
    if value.startswith('|'):
        value = value[1:]
    if value.endswith('|'):
        value = value[:-1]
    return [cell.strip() for cell in value.split('|')]


def _is_table_separator(line: str) -> bool:
    cells = _split_table_row(line)
    return len(cells) >= 2 and all(
        cell and all(char in '-:' for char in cell) and '-' in cell
        for cell in cells
    )


def format_plain_text(value: str) -> str:
    """Convert common Markdown formatting into chat-friendly plain text."""
    lines = value.replace('\r\n', '\n').replace('\r', '\n').split('\n')
    output: list[str] = []
    index = 0

    while index < len(lines):
        line = lines[index]

        # Convert Markdown tables into one readable line per data row.
        if '|' in line and index + 1 < len(lines) and _is_table_separator(lines[index + 1]):
            headers = _split_table_row(line)
            index += 2
            while index < len(lines) and '|' in lines[index] and lines[index].strip():
                cells = _split_table_row(lines[index])
                parts = []
                for column, cell in enumerate(cells):
                    if not cell:
                        continue
                    label = headers[column] if column < len(headers) and headers[column] else f'Поле {column + 1}'
                    parts.append(f'{label}: {cell}')
                if parts:
                    output.append('- ' + '; '.join(parts))
                index += 1
            continue

        stripped = line.strip()
        if not stripped or all(char in '-*_=' for char in stripped):
            output.append('')
            index += 1
            continue

        # Remove heading, quote, and list markers that depend on Markdown rendering.
        line = re.sub(r'^\s{0,3}#{1,6}\s*', '', line)
        line = re.sub(r'^\s{0,3}>\s?', '', line)
        line = re.sub(r'^\s*\*\s+', '- ', line)

        # Keep link text and destination, but remove Markdown syntax.
        line = re.sub(r'!\[([^\]]*)\]\((https?://[^)\s]+)\)', r'\1 (\2)', line)
        line = re.sub(r'\[([^\]]+)\]\((https?://[^)\s]+)\)', r'\1 (\2)', line)
        line = re.sub(r'`{1,3}', '', line)
        line = line.replace('**', '').replace('__', '').replace('~~', '')
        line = re.sub(r'(?<!\*)\*([^*\n]+)\*(?!\*)', r'\1', line)
        line = re.sub(r'(?<!_)_([^_\n]+)_(?!_)', r'\1', line)
        output.append(line.rstrip())
        index += 1

    # Collapse excessive blank lines and trim the final message.
    result = '\n'.join(output)
    result = re.sub(r'\n{3,}', '\n\n', result)
    return result.strip()


def generate(job: dict[str, Any], state: dict[str, Any]) -> tuple[str, Any]:
    messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    messages.extend(select_context(job, state))
    response = client.chat.completions.create(
        model=MODEL,
        messages=messages,
        # OpenRouter сначала использует MODEL, а при ошибке пробует
        # модели из models в указанном порядке.
        extra_body={
            "reasoning": {"enabled": True},
            "models": [MODEL, *FALLBACK_MODELS],
        },
    )
    served_model = getattr(response, "model", None)
    if served_model and served_model != MODEL:
        log.warning("Основная модель %s недоступна; ответ получен от резервной модели %s", MODEL, served_model)
    message = response.choices[0].message
    content = message.content
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("OpenRouter вернул пустой текст ответа")
    dumped = message.model_dump(exclude_none=True)
    reasoning_details = dumped.get("reasoning_details")
    return format_plain_text(content.strip()), reasoning_details


def process_job(job: dict[str, Any], state: dict[str, Any]) -> None:
    job_id = job.get("id")
    chat_id = job.get("chatId")
    if not isinstance(job_id, int) or not isinstance(chat_id, int):
        raise RuntimeError("Некорректный формат задания от /ai/next")

    log.info("Получено задание %s (чат %s)", job_id, chat_id)
    answer, reasoning_details = generate(job, state)
    result = server_request("/ai/reply", {"jobId": job_id, "text": answer})
    if not result.get("ok"):
        raise RuntimeError(f"Сервер не принял ответ: {result}")

    if reasoning_details is not None:
        state[str(chat_id)] = {
            "content": answer,
            "reasoning_details": reasoning_details,
        }
        save_state(state)
    else:
        state.pop(str(chat_id), None)
        save_state(state)
    log.info("Ответ на задание %s отправлен", job_id)


def main() -> None:
    if not BRIDGE_TOKEN:
        raise SystemExit("Переменная AVORERXM_AI_TOKEN пустая")
    if not OPENROUTER_API_KEY:
        raise SystemExit("Переменная OPENROUTER_API_KEY пустая")
    if RATE_LIMIT_MAX_WAIT < 1:
        raise SystemExit("OPENROUTER_429_MAX_WAIT_SECONDS должен быть не меньше 1")

    state = load_state()
    consecutive_rate_limits = 0
    log.info("AVORERXM OpenRouter Bridge запущен")
    log.info("Сервер: %s", SERVER)
    log.info("Основная модель: %s", MODEL)
    if FALLBACK_MODELS:
        log.info("Резервные модели: %s", ", ".join(FALLBACK_MODELS))
    else:
        log.warning("Резервные модели не настроены")
    log.info("Reasoning включён; контекст: последние 10 сообщений диалога")

    while True:
        try:
            result = server_request("/ai/next")
            job = result.get("job") if isinstance(result, dict) else None
            if not job:
                time.sleep(POLL_SECONDS)
                continue
            try:
                process_job(job, state)
                consecutive_rate_limits = 0
            except APIStatusError as error:
                status = error.status_code
                if status == 429:
                    consecutive_rate_limits += 1
                    fallback_wait = min(
                        60 * (2 ** min(consecutive_rate_limits - 1, 10)),
                        RATE_LIMIT_MAX_WAIT,
                    )
                    wait_seconds = retry_delay_seconds(
                        error.response.headers,
                        fallback=fallback_wait,
                        maximum=RATE_LIMIT_MAX_WAIT,
                    )
                    log.warning(
                        "OpenRouter ограничил запросы (HTTP 429). "
                        "Пауза %s сек.; задание останется в очереди и будет повторено.",
                        wait_seconds,
                    )
                    time.sleep(wait_seconds)
                elif status in (401, 403):
                    log.error("OpenRouter отклонил API-ключ (HTTP %s); проверьте секрет в env-файле", status)
                    time.sleep(300)
                elif status == 402:
                    log.error("OpenRouter сообщил об исчерпании баланса/кредита (HTTP 402); проверьте аккаунт и лимиты")
                    time.sleep(300)
                else:
                    log.exception("Ошибка OpenRouter HTTP %s", status)
                    time.sleep(30)
            except (HTTPError, URLError) as error:
                log.exception("Ошибка HTTP при обработке задания: %s", error)
                time.sleep(30)
            except Exception:
                log.exception("Не удалось обработать задание %s; оно вернётся в очередь после истечения аренды", job.get("id"))
                time.sleep(15)
        except (HTTPError, URLError) as error:
            log.exception("Не удалось опросить AVORERXM API: %s", error)
            time.sleep(15)
        except KeyboardInterrupt:
            log.info("Остановка моста")
            break
        except Exception:
            log.exception("Ошибка основного цикла")
            time.sleep(15)


if __name__ == "__main__":
    main()
