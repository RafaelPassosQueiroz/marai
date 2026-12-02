"""Transactional account emails sent over HTTPS using the existing HTTP client."""

import logging

import httpx
from email_validator import validate_email

from ..config import settings
from ..models import now
from .auth_codes import CODE_VALIDITY_MINUTES, VERIFY_EMAIL, CodeDelivery

logger = logging.getLogger(__name__)
BREVO_SEND_URL = "https://api.brevo.com/v3/smtp/email"


class EmailDeliveryError(Exception):
    pass


def email_sender() -> dict[str, str]:
    try:
        address = validate_email(
            settings.brevo_from_email.strip(), check_deliverability=False
        ).normalized
        if not settings.brevo_api_key.strip():
            raise ValueError()
    except ValueError:
        raise EmailDeliveryError() from None
    return {"email": address, "name": settings.brevo_from_name.strip() or "Marai"}


async def send_account_email(sender, recipient: str, purpose: str, delivery: CodeDelivery):
    if purpose == VERIFY_EMAIL:
        subject = "Confirme seu e-mail no Marai"
        copy = "Confirme seu endereço para acessar sua conta e começar a conversar."
    else:
        subject = "Redefina sua senha do Marai"
        copy = "Recebemos um pedido para trocar a senha da sua conta."
    code = delivery.code
    instruction = "Volte ao Marai e digite o código abaixo."
    expiry = f"O código é de uso único e expira em {CODE_VALIDITY_MINUTES} minutos."
    reminder = "Se você não fez esse pedido, ignore este e-mail."
    email_html = f'''<!doctype html>
<html lang="pt-BR"><body style="margin:0;background:#e7f2ed;color:#254339;font-family:Arial,sans-serif">
<main style="max-width:520px;margin:24px auto;padding:28px;background:#fff;border-radius:16px">
<p style="margin:0;color:#35694e;font-size:24px;font-weight:bold">Marai</p>
<h1 style="font-size:22px">{subject}</h1>
<p>{copy}</p><p>{instruction}</p>
<p style="margin:26px 0"><strong style="background:#e7f2ed;color:#254339;
font-size:24px;letter-spacing:4px;padding:12px 18px;border-radius:8px;display:inline-block">{code}</strong></p>
<p>{expiry}</p><p>{reminder}</p>
</main></body></html>'''

    try:
        async with httpx.AsyncClient(timeout=8, follow_redirects=False) as client:
            if now() >= delivery.expires_at:
                raise EmailDeliveryError()
            response = await client.post(
                BREVO_SEND_URL,
                headers={"api-key": settings.brevo_api_key.strip(), "accept": "application/json"},
                json={
                    "sender": sender,
                    "to": [{"email": recipient}],
                    "subject": subject,
                    "htmlContent": email_html,
                    "textContent": f"Marai\n\n{subject}\n\n{copy}\n\n{instruction}\n{code}\n\n{expiry}\n{reminder}",
                    "headers": {"idempotencyKey": delivery.id},
                },
            )
            if response.status_code == 201:
                payload = response.json()
                message_id = payload.get("messageId") if isinstance(payload, dict) else None
                if isinstance(message_id, str) and message_id.strip():
                    return
            logger.warning("Brevo não confirmou o envio de um código (HTTP %s).", response.status_code)
    except (httpx.HTTPError, ValueError):
        # A timeout may occur after acceptance. Let the user ask for a new
        # code after the cooldown instead of repeating an ambiguous submission.
        logger.warning("Não foi possível confirmar o envio de um código pelo Brevo.")
    raise EmailDeliveryError()
