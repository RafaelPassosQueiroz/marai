import sys
from pathlib import Path
from typing import Literal

from pydantic import Field, SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parents[2]
IS_WORKER = sys.platform == "emscripten"
BODY_OVERHEAD_BYTES = 65_536


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=ROOT / ".env", extra="ignore")

    database_url: str = "postgresql+psycopg://marai:marai_local@127.0.0.1:5433/marai"
    gemini_api_key: str = ""
    ai_keyring: str = ""
    ai_key_version: str = "v1"
    shared_gemini_enabled: bool = False
    shared_speechify_enabled: bool = False
    openrouter_api_key: str = ""
    ai_shared_models: dict[str, list[str]] = Field(default_factory=dict)
    ai_quota_limits: str = "{}"
    ai_shared_margin: float = Field(0.2, ge=0, lt=1)
    groq_api_key: str = ""
    speechify_api_key: str = ""
    gemini_model: str = "gemini-3.5-flash-lite"
    gemini_tts_model: str = "gemini-3.8-flash-lite-tts"
    groq_model: str = "openai/gpt-oss-120b"
    groq_stt_model: str = "whisper-large-v3-turbo"
    generation_provider: Literal["gemini", "groq"] = "gemini"
    moderation_provider: Literal["gemini", "groq"] = "gemini"
    summary_provider: Literal["gemini", "groq"] = "gemini"
    gemini_moderation_model: str = ""
    groq_moderation_model: str = ""
    gemini_summary_model: str = ""
    groq_summary_model: str = ""
    llm_attempt_seconds: int = Field(55, ge=5, le=90)
    turn_deadline_seconds: int = Field(120, ge=20, le=180)
    async_conversations: bool = False
    durable_ai_state: bool = False
    multimodal_audio_models: list[str] = Field(default_factory=lambda: ["gemini-3.5-flash-lite", "gemini-3.5-flash"])
    diagnostics_sample_percent: int = Field(0, ge=0, le=5)
    diagnostics_enabled: bool = False
    diagnostics_token: SecretStr = SecretStr('')
    tts_provider: str = "edge"
    frontend_url: str = "http://localhost:5173"
    cookie_secure: bool = False
    session_days: int = 14
    gemini_cooldown_seconds: int = 300
    max_audio_seconds: int = 120
    max_audio_bytes: int = 8_388_608
    auth_code_secret: str = ""
    brevo_api_key: str = ""
    brevo_from_email: str = ""
    brevo_from_name: str = "Marai"
    deepl_api_key: str = ""


if IS_WORKER:
    from workers import env

    # The request supplies the origin and the Hyperdrive connection. Read
    # application settings from bindings so imports can be snapshotted.
    local_only = {"database_url", "frontend_url", "cookie_secure"}
    worker_values = {
        name: value
        for name in Settings.model_fields
        if name not in local_only
        and isinstance(value := getattr(env, name.upper(), None), (str, int))
    }
    if worker_values.get("tts_provider") != "gemini":
        worker_values["tts_provider"] = "speechify"
    for name in ("ai_shared_models", "multimodal_audio_models"):
        if isinstance(worker_values.get(name), str):
            import json
            worker_values[name] = json.loads(worker_values[name])
    settings = Settings(_env_file=None, cookie_secure=True, **worker_values)
    # Each shared account must have verified free-only billing and institutional access.
    if settings.groq_model not in settings.ai_shared_models.get("groq", []) and settings.groq_stt_model not in settings.ai_shared_models.get("groq", []):
        settings.groq_api_key = ""
    if not settings.shared_gemini_enabled or settings.gemini_model not in settings.ai_shared_models.get("gemini", []):
        settings.gemini_api_key = ""
    if not settings.shared_speechify_enabled or "simba-3.5" not in settings.ai_shared_models.get("speechify", []):
        settings.speechify_api_key = ""
else:
    settings = Settings()
