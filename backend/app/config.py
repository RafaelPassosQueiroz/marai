import sys
from pathlib import Path
from typing import Literal

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict

ROOT = Path(__file__).resolve().parents[2]
IS_WORKER = sys.platform == "emscripten"
BODY_OVERHEAD_BYTES = 65_536


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=ROOT / ".env", extra="ignore")

    database_url: str = "postgresql+psycopg://marai:marai_local@127.0.0.1:5433/marai"
    gemini_api_key: str = ""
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
    diagnostics_sample_percent: int = Field(0, ge=0, le=5)
    tts_provider: str = "edge"
    frontend_url: str = "http://localhost:5173"
    cookie_secure: bool = False
    session_days: int = 14
    gemini_cooldown_seconds: int = 300
    max_audio_seconds: int = 120
    max_audio_bytes: int = 8_388_608
    google_client_id: str = ""
    google_client_secret: str = ""
    google_redirect_uri: str = "http://localhost:8001/api/auth/google/callback"
    oauth_state_secret: str = ""
    auth_code_secret: str = ""
    brevo_api_key: str = ""
    brevo_from_email: str = ""
    brevo_from_name: str = "Marai"
    deepl_api_key: str = ""


if IS_WORKER:
    from workers import env

    # The request supplies the origin and the Hyperdrive connection. Read
    # application settings from bindings so imports can be snapshotted.
    local_only = {"database_url", "frontend_url", "cookie_secure", "google_redirect_uri"}
    worker_values = {
        name: value
        for name in Settings.model_fields
        if name not in local_only
        and isinstance(value := getattr(env, name.upper(), None), (str, int))
    }
    if worker_values.get("tts_provider") != "gemini":
        worker_values["tts_provider"] = "speechify"
    settings = Settings(_env_file=None, cookie_secure=True, **worker_values)
else:
    settings = Settings()
