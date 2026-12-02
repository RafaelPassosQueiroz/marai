"""DeepL lookup, independent of conversation generation and persistence."""

from collections import OrderedDict
from hashlib import sha256
from time import monotonic

import httpx

from ..config import settings
from .safety import REFUSALS, locally_blocked

ENDPOINT = "https://api-free.deepl.com/v2/translate"
# Source codes identify the language. Target codes can specify a regional variant.
LANGUAGES = {
    "pt-BR": ("PT", "PT-BR"),
    "en": ("EN", "EN-US"),
    "es": ("ES", "ES"),
    "fr": ("FR", "FR"),
    "de": ("DE", "DE"),
    "it": ("IT", "IT"),
    "ja": ("JA", "JA"),
    "ko": ("KO", "KO"),
    "zh-CN": ("ZH", "ZH-HANS"),
    "ar": ("AR", "AR"),
    "ru": ("RU", "RU"),
    "nl": ("NL", "NL"),
    "pl": ("PL", "PL"),
    "tr": ("TR", "TR"),
    "hi": ("HI", "HI"),
    "sv": ("SV", "SV"),
}
LIMIT_MESSAGE = "A cota gratuita do DeepL foi esgotada. O limite de 1 milhão de caracteres não se renova."
UNAVAILABLE_MESSAGE = "O tradutor está indisponível no momento. Tente novamente em instantes."
CREDENTIAL_MESSAGE = "O DeepL recusou a credencial do tradutor. Contate o administrador do Marai."
CACHE_TTL_SECONDS = 300
CACHE_SIZE = 128

# Keep repeat lookups within one user and one Worker instance. Never persist submitted text.
TranslationKey = tuple[str, str, str, bytes]
_recent_translations: OrderedDict[TranslationKey, tuple[float, str]] = OrderedDict()
_pending_translations: set[TranslationKey] = set()


class TranslationError(Exception):
    def __init__(self, message: str, status: int = 503):
        super().__init__(message)
        self.status = status


async def translate(text: str, source: str, target: str, *, user_id: str) -> dict:
    if len(text.encode("utf-8")) > 500:
        raise TranslationError("Use no máximo 500 bytes por consulta. Reduza o texto e tente novamente.", 422)
    text = text.strip()
    if not text:
        raise TranslationError("Digite uma palavra ou frase para traduzir.", 422)
    if source not in LANGUAGES or target not in LANGUAGES or source == target:
        raise TranslationError("Escolha dois idiomas diferentes entre as opções disponíveis.", 422)
    # Preserve local content restrictions without calling an AI or changing the conversation.
    if locally_blocked(text):
        raise TranslationError(REFUSALS["pt"], 422)

    api_key = settings.deepl_api_key.strip()
    if not api_key:
        raise TranslationError("O tradutor DeepL ainda não foi configurado.")
    if not api_key.isascii() or not api_key.isprintable() or " " in api_key:
        raise TranslationError(CREDENTIAL_MESSAGE)

    key = (user_id, source, target, sha256(text.encode("utf-8")).digest())
    now = monotonic()
    while _recent_translations and next(iter(_recent_translations.values()))[0] <= now:
        _recent_translations.popitem(last=False)
    cached = _recent_translations.get(key)
    if cached:
        translated = cached[1]
    else:
        if key in _pending_translations:
            raise TranslationError("Esta tradução já está em andamento. Aguarde um instante.", 409)
        _pending_translations.add(key)
        try:
            translated = await _request_translation(text, LANGUAGES[source][0], LANGUAGES[target][1], api_key)
            if locally_blocked(translated):
                raise TranslationError(REFUSALS["pt"], 422)
            _recent_translations[key] = (monotonic() + CACHE_TTL_SECONDS, translated)
            if len(_recent_translations) > CACHE_SIZE:
                _recent_translations.popitem(last=False)
        finally:
            _pending_translations.discard(key)

    return {"translated_text": translated, "source": source, "target": target, "provider": "DeepL"}


async def _request_translation(text: str, source: str, target: str, api_key: str) -> str:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(12, connect=5), follow_redirects=False) as client:
            response = await client.post(
                ENDPOINT,
                headers={"Authorization": f"DeepL-Auth-Key {api_key}"},
                json={"text": [text], "source_lang": source, "target_lang": target},
            )
    except httpx.TimeoutException:
        raise TranslationError("O tradutor demorou para responder. Tente novamente em instantes.", 504) from None
    except httpx.RequestError:
        raise TranslationError(UNAVAILABLE_MESSAGE) from None

    if response.status_code == 456:
        raise TranslationError(LIMIT_MESSAGE, 456)
    if response.status_code in (401, 403):
        raise TranslationError(CREDENTIAL_MESSAGE)
    if response.status_code == 429:
        raise TranslationError("O DeepL recebeu muitas consultas. Aguarde um pouco e tente novamente.", 429)
    if response.status_code in (400, 413):
        raise TranslationError("Não foi possível traduzir esse texto. Confira os idiomas e tente novamente.", 422)
    if response.status_code >= 500:
        raise TranslationError(UNAVAILABLE_MESSAGE)
    if not response.is_success:
        raise TranslationError("O DeepL retornou uma resposta inesperada. Tente novamente.", 502)

    try:
        payload = response.json()
    except ValueError:
        raise TranslationError("O DeepL retornou uma resposta inesperada. Tente novamente.", 502) from None
    translations = payload.get("translations") if isinstance(payload, dict) else None
    first = translations[0] if isinstance(translations, list) and translations else None
    result = first.get("text") if isinstance(first, dict) else None
    if not isinstance(result, str) or not result.strip():
        raise TranslationError("O tradutor não retornou uma tradução. Tente outra palavra ou frase.", 502)
    return result.strip()
