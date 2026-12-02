import json
from datetime import timedelta
from uuid import UUID, uuid4

import httpx
import pytest

from app.config import settings
from app.models import now
from app.services import account_email
from app.services.auth_codes import CodeDelivery, RESET_PASSWORD, VERIFY_EMAIL


@pytest.fixture
def sender(monkeypatch):
    monkeypatch.setattr(settings, "brevo_from_email", "auth@example.com")
    monkeypatch.setattr(settings, "brevo_from_name", "Marai Teste")
    monkeypatch.setattr(settings, "brevo_api_key", "api-test-only")
    return account_email.email_sender()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("purpose", "subject"),
    [(VERIFY_EMAIL, "Confirme seu e-mail no Marai"), (RESET_PASSWORD, "Redefina sua senha do Marai")],
)
async def test_brevo_request_sends_an_unlinked_code_in_both_formats(respx_mock, sender, purpose, subject):
    route = respx_mock.post("https://api.brevo.com/v3/smtp/email").mock(
        return_value=httpx.Response(201, json={"messageId": "<test@example.com>"})
    )
    delivery = CodeDelivery(str(uuid4()), "001234", now() + timedelta(minutes=10))
    await account_email.send_account_email(sender, "friend@example.com", purpose, delivery)
    request = route.calls.last.request
    message = json.loads(request.content)
    assert route.call_count == 1
    assert request.headers["api-key"] == "api-test-only"
    assert message["to"] == [{"email": "friend@example.com"}]
    assert message["sender"] == {"email": "auth@example.com", "name": "Marai Teste"}
    assert message["subject"] == subject
    assert message["headers"] == {"idempotencyKey": delivery.id}
    assert UUID(message["headers"]["idempotencyKey"]).version == 4
    assert "scheduledAt" not in message
    for body in (message["textContent"], message["htmlContent"]):
        assert delivery.code in body and "10 minutos" in body
        assert "href" not in body and "http" not in body and "api-test-only" not in body
    assert "code=" not in repr(delivery)
    assert delivery.code not in str(request.url)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("status", "body"),
    [(201, {}), (201, {"messageId": 1234}), (400, {}), (402, {}), (429, {}), (503, {})],
)
async def test_brevo_rejection_or_incomplete_success_is_not_retried(respx_mock, sender, status, body, caplog):
    route = respx_mock.post(account_email.BREVO_SEND_URL).mock(
        return_value=httpx.Response(status, json={**body, "diagnostic": "private-provider-body"})
    )
    delivery = CodeDelivery(str(uuid4()), "001234", now() + timedelta(minutes=10))
    with pytest.raises(account_email.EmailDeliveryError):
        await account_email.send_account_email(sender, "friend@example.com", VERIFY_EMAIL, delivery)
    assert route.call_count == 1
    assert "private-provider-body" not in caplog.text and delivery.code not in caplog.text


@pytest.mark.asyncio
async def test_provider_timeout_is_ambiguous_and_not_retried(respx_mock, sender, caplog):
    route = respx_mock.post(account_email.BREVO_SEND_URL).mock(
        side_effect=httpx.ReadTimeout("private-provider-body")
    )
    with pytest.raises(account_email.EmailDeliveryError):
        await account_email.send_account_email(
            sender, "friend@example.com", RESET_PASSWORD,
            CodeDelivery(str(uuid4()), "001234", now() + timedelta(minutes=10)),
        )
    assert route.call_count == 1 and "private-provider-body" not in caplog.text


@pytest.mark.asyncio
async def test_expired_code_is_not_submitted_to_brevo(respx_mock, sender):
    route = respx_mock.post(account_email.BREVO_SEND_URL)
    with pytest.raises(account_email.EmailDeliveryError):
        await account_email.send_account_email(
            sender, "friend@example.com", RESET_PASSWORD,
            CodeDelivery(str(uuid4()), "001234", now() - timedelta(seconds=1)),
        )
    assert not route.called


def test_brevo_requires_a_sender_and_api_key(monkeypatch, sender):
    monkeypatch.setattr(settings, "brevo_from_email", "")
    with pytest.raises(account_email.EmailDeliveryError):
        account_email.email_sender()
    monkeypatch.setattr(settings, "brevo_from_email", sender["email"])
    monkeypatch.setattr(settings, "brevo_api_key", "")
    with pytest.raises(account_email.EmailDeliveryError):
        account_email.email_sender()
