"use strict";

const RESEND_URL = "https://api.resend.com/emails";
const SENDER = "AVORERXML <noreply@avorerxml.ru>";

async function sendEmail({ to, subject, text, html }) {
  const apiKey = process.env.RESEND_API_KEY;

  if (!apiKey) {
    throw new Error("Почтовый сервис не настроен.");
  }

  let response;

  try {
    response = await fetch(RESEND_URL, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: SENDER,
        to: [to],
        subject,
        text,
        html
      }),
      signal: AbortSignal.timeout(10000)
    });
  } catch (error) {
    const safeError = new Error(
      error.name === "TimeoutError"
        ? "Истекло время ожидания почтового сервиса."
        : "Не удалось связаться с почтовым сервисом."
    );
    safeError.code = error.name === "TimeoutError" ? "EMAIL_TIMEOUT" : "EMAIL_NETWORK";
    throw safeError;
  }

  if (!response.ok) {
    const safeError = new Error("Почтовый сервис отклонил отправку.");
    safeError.code = "EMAIL_PROVIDER";
    safeError.status = response.status;
    throw safeError;
  }

  return true;
}

module.exports = { sendEmail };
