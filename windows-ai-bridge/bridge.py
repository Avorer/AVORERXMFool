#!/usr/bin/env python3
"""Windows-side AVORERXM bridge for a local BigMoeOnEdge OpenAI-compatible API."""

import json
import os
import sys
import time
import urllib.error
import urllib.request

from openai import OpenAI

SERVER = os.environ.get("AVORERXM_AI_SERVER", "https://xm-api.avorerxml.ru").rstrip("/")
TOKEN = os.environ.get("AVORERXM_AI_TOKEN", "").strip()
LOCAL_BASE = os.environ.get("BIGMOE_BASE_URL", "http://127.0.0.1:8765/v1")
LOCAL_MODEL = os.environ.get("BIGMOE_MODEL", "model_q4_k_m.gguf")
SYSTEM_PROMPT = os.environ.get(
    "BIGMOE_SYSTEM_PROMPT",
    "Ты локальный ИИ-помощник AVORERXM. Отвечай полезно, ясно и на языке собеседника."
)

if not TOKEN:
    print("Не задана переменная AVORERXM_AI_TOKEN.", file=sys.stderr)
    sys.exit(2)

client = OpenAI(base_url=LOCAL_BASE, api_key="local", timeout=900.0)


def request(path, method="GET", payload=None):
    data = None if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(
        SERVER + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + TOKEN,
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
        },
    )
    with urllib.request.urlopen(req, timeout=40) as response:
        raw = response.read()
        return json.loads(raw.decode("utf-8")) if raw else {}


def main():
    print("AVORERXM AI bridge запущен.")
    print("Сервер:", SERVER)
    print("Локальная модель:", LOCAL_MODEL)
    while True:
        try:
            result = request("/ai/next")
            job = result.get("job")
            if not job:
                time.sleep(2)
                continue

            messages = [{"role": "system", "content": SYSTEM_PROMPT}]
            messages.extend(job.get("messages", []))
            print("Задание", job["id"], "— генерирую ответ...")
            completion = client.chat.completions.create(
                model=LOCAL_MODEL,
                messages=messages,
            )
            answer = completion.choices[0].message.content
            if not isinstance(answer, str) or not answer.strip():
                raise RuntimeError("BigMoeOnEdge вернул пустой ответ.")

            request("/ai/reply", "POST", {"jobId": job["id"], "text": answer})
            print("Задание", job["id"], "— ответ отправлен.")
        except urllib.error.HTTPError as error:
            detail = error.read().decode("utf-8", errors="replace")[:500]
            print("Ошибка AVORERXM API:", error.code, detail, file=sys.stderr)
            time.sleep(5)
        except Exception as error:
            print("Ошибка моста или локальной модели:", str(error), file=sys.stderr)
            print("Повторная проверка через 10 секунд.", file=sys.stderr)
            time.sleep(10)


if __name__ == "__main__":
    main()
