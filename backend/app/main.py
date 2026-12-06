"""Marai HTTP application composition; business state lives in ViewModels."""

import secrets
from fastapi import FastAPI, Depends, HTTPException, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from starlette.datastructures import MutableHeaders
from starlette.middleware.sessions import SessionMiddleware
from sqlalchemy import text
from sqlalchemy.orm import Session as DBSession
from .config import BODY_OVERHEAD_BYTES, IS_WORKER, ROOT, settings
from .database import get_db, inline_on_workers
from .diagnostics import DiagnosticsMiddleware
from .views import ai_settings, auth, characters, conversations, translation, voice

app = FastAPI(title="Marai", version="1.0.0")


@app.exception_handler(RequestValidationError)
async def validation_error(request: Request, exc: RequestValidationError):
    if request.url.path.startswith("/api/my-ai"):
        return JSONResponse({"detail": "Confira os dados informados."}, status_code=422)
    if request.url.path.startswith("/api/auth/"):
        field = exc.errors()[0]["loc"][-1]
        detail = {
            "email": "Informe um e-mail válido.",
            "name": "Informe seu nome com até 80 caracteres.",
            "password": "A senha deve ter entre 10 e 128 caracteres.",
            "password_confirmation": "Confirme a nova senha.",
            "code": "Informe um código de seis dígitos.",
        }.get(field, "Confira os campos e tente novamente.")
        return JSONResponse({"detail": detail}, status_code=422)
    return await request_validation_exception_handler(request, exc)


if not IS_WORKER:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[settings.frontend_url.rstrip("/")],
        allow_credentials=True,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
        allow_headers=["Content-Type", "X-Marai-Interaction"],
        expose_headers=["Retry-After"],
    )
# Only OAuth state uses this signed cookie. Persistent login uses revocable server-side sessions.
oauth_state_secret = settings.oauth_state_secret
if not IS_WORKER and not oauth_state_secret:
    state_path = ROOT / ".runtime" / "oauth-state-secret"
    state_path.parent.mkdir(exist_ok=True)
    if not state_path.exists():
        state_path.write_text(secrets.token_urlsafe(48), encoding="utf-8")
    oauth_state_secret = state_path.read_text().strip()
if oauth_state_secret:
    app.add_middleware(
        SessionMiddleware,
        secret_key=oauth_state_secret,
        session_cookie="marai_oauth",
        same_site="lax",
        https_only=settings.cookie_secure,
    )


class RequestSafetyMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)

        async def secure_response(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["Referrer-Policy"] = "no-referrer" if scope["path"].startswith("/api/my-ai") else "strict-origin-when-cross-origin"
                headers["Permissions-Policy"] = "camera=(), geolocation=(), microphone=(self)"
                headers["X-Frame-Options"] = "DENY"
                if scope["path"].startswith("/api"):
                    headers["Cache-Control"] = "no-store"
            await send(message)

        if scope["method"] in ("POST", "PUT", "PATCH", "DELETE"):
            request = Request(scope)
            origin = request.headers.get("origin")
            if origin:
                allowed = {str(request.base_url).rstrip("/")}
                if not IS_WORKER:
                    allowed.add(settings.frontend_url.rstrip("/"))
                if origin not in allowed:
                    response = JSONResponse({"detail": "Origem da solicitação não permitida."}, status_code=403)
                    return await response(scope, receive, secure_response)
            size = request.headers.get("content-length")
            if size and (not size.isdecimal() or int(size) > settings.max_audio_bytes + BODY_OVERHEAD_BYTES):
                response = JSONResponse({"detail": "Arquivo muito grande."}, status_code=413)
                return await response(scope, receive, secure_response)
        await self.app(scope, receive, secure_response)


app.add_middleware(RequestSafetyMiddleware)
app.add_middleware(DiagnosticsMiddleware)


@app.get("/api/health")
@inline_on_workers
def health(db: DBSession = Depends(get_db)):
    try:
        db.execute(text("SELECT 1"))
    except Exception:
        raise HTTPException(503, "Banco de dados indisponível. Inicie o PostgreSQL.")
    return {"status": "ok", "database": db.get_bind().dialect.name}


@app.get("/api/config")
async def config():
    return {
        "google_enabled": auth.google_enabled,
        "max_audio_seconds": settings.max_audio_seconds,
        "max_audio_bytes": settings.max_audio_bytes,
        "ai_configured": bool(settings.gemini_api_key or settings.groq_api_key or settings.openrouter_api_key),
        "personal_ai": bool(settings.ai_keyring),
        "voice_provider": settings.tts_provider,
    }


for router in (ai_settings.router, auth.router, characters.router, conversations.router, voice.router, translation.router):
    app.include_router(router)

# Built frontend is served by FastAPI as a single-origin local application.
dist = ROOT / "frontend" / "dist"
if not IS_WORKER and dist.exists():
    app.mount("/assets", StaticFiles(directory=dist / "assets"), name="assets")

    @app.get("/{path:path}")
    def frontend(path: str):
        if path.startswith("api/"):
            raise HTTPException(404, "Rota não encontrada.")
        candidate = (dist / path).resolve()
        if candidate.is_relative_to(dist.resolve()) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(dist / "index.html")
