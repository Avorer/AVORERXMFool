#!/usr/bin/env python3
"""AVORERXM AI bridge: AVORERXM queue -> OpenRouter Chat Completions."""

import json
import logging
import os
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
BASE_URL = "https://openrouter.ai/api/v1"
POLL_SECONDS = int(os.environ.get("POLL_SECONDS", "3"))
RATE_LIMIT_MAX_WAIT = int(os.environ.get("OPENROUTER_429_MAX_WAIT_SECONDS", "3600"))
STATE_FILE = Path(os.environ.get("REASONING_STATE_FILE", "/var/lib/avorerxm-ai/reasoning.json"))
SYSTEM_PROMPT = (
    "Ты ИИ-ассистент мессенджера AVORERXM. Отвечай на русском языке, "
    "если пользователь не попросил другой язык. Отвечай естественно, "
    "понятно и по существу. Выполняй запрос полностью."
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

    context = []
    if last_user > 0 and clean[last_user - 1]["role"] == "assistant":
        previous = clean[last_user - 1]
        saved = state.get(str(job.get("chatId")), {})
        if (saved.get("content") == previous["content"]
                and isinstance(saved.get("reasoning_details"), (list, dict))):
            previous["reasoning_details"] = saved["reasoning_details"]
        context.append(previous)
    context.append(clean[last_user])
    return context


def generate(job: dict[str, Any], state: dict[str, Any]) -> tuple[str, Any]:
    messages = [{"role": "system", "content": SYSTEM_PROMPT}]
    messages.extend(select_context(job, state))
    response = client.chat.completions.create(
        model=MODEL,
        messages=messages,
        extra_body={"reasoning": {"enabled": True}},
    )
    message = response.choices[0].message
    content = message.content
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("OpenRouter вернул пустой текст ответа")
    dumped = message.model_dump(exclude_none=True)
    reasoning_details = dumped.get("reasoning_details")
    return content.strip(), reasoning_details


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
    log.info("Модель: %s", MODEL)
    log.info("Reasoning включён; контекст: предыдущий ответ + последнее сообщение пользователя")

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
