import hashlib
import logging

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import RedirectResponse
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session as DBSession
from sqlalchemy.exc import IntegrityError, SQLAlchemyError
from ..config import IS_WORKER, settings
from ..database import database_session, get_db, inline_on_workers
from ..session_reads import read_account
from ..models import Session, User, now
from ..schemas import (
    AuthCodeInput,
    Credentials,
    EmailInput,
    PasswordResetInput,
    Registration,
    RegistrationOutput,
    UserOutput,
    normalize_email,
)
from ..security import (
    COOKIE,
    DUMMY_HASH,
    client_ip,
    establish_session,
    hasher,
    session_user,
    verify_password,
)
from ..services.account_email import EmailDeliveryError, email_sender, send_account_email
from ..services.auth_codes import (
    INVALID_CODE,
    RESET_PASSWORD,
    VERIFY_EMAIL,
    auth_code_secret,
    check_code,
    invalidate_codes,
    issue_code,
    limit_auth_request,
    lock_user,
    locked_code,
    user_by_email,
)

logger = logging.getLogger(__name__)
EMAIL_UNAVAILABLE = "Não foi possível enviar o e-mail agora. Tente novamente em instantes."
EMAIL_IN_USE = "Já existe uma conta com esse e-mail. Entre na sua conta."

google_enabled = bool(
    settings.google_client_id
    and settings.google_client_secret
    and (not IS_WORKER or settings.oauth_state_secret)
)
class GoogleOAuth:
    @property
    def google(self):
        # Preserve the SDK's Rust seeding hook before Authlib imports hashes.
        import cryptography.exceptions
        from authlib.integrations.starlette_client import OAuth

        registry = OAuth()
        registry.register(
            name="google",
            client_id=settings.google_client_id,
            client_secret=settings.google_client_secret,
            server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
            client_kwargs={"scope": "openid email profile"},
        )
        return registry.google


oauth = GoogleOAuth()
router = APIRouter()


async def password_work(request: Request, operation, *args):
    if not IS_WORKER:
        return await run_in_threadpool(operation, *args)
    try:
        worker = request.scope["env"].PASSWORD_KDF.getByName("marai-auth")
        return await getattr(worker, operation.__name__)(*args)
    except Exception:
        raise HTTPException(503, "A autenticação está temporariamente indisponível.") from None


def clear_session_cookie(response: Response):
    response.delete_cookie(
        COOKIE, path="/", httponly=True, secure=settings.cookie_secure, samesite="lax"
    )


async def send_verification(db, user: User) -> bool:
    if user.email_verified:
        return False
    sender = email_sender()
    key = auth_code_secret()
    account = lock_user(db, user.id)
    if account is None or account.email_verified:
        return False
    recipient = normalize_email(account.email)
    delivery = issue_code(db, account.id, VERIFY_EMAIL, key)
    await send_account_email(sender, recipient, VERIFY_EMAIL, delivery)
    return True


async def initial_verification(db, user: User) -> bool:
    try:
        return await send_verification(db, user)
    except (EmailDeliveryError, HTTPException):
        # The account and its limited session have already been committed.
        return False
    except SQLAlchemyError:
        db.rollback()
        logger.warning("Não foi possível preparar um e-mail de confirmação.")
        return False


@router.post("/api/auth/register", response_model=RegistrationOutput)
async def register(
    data: Registration,
    request: Request,
    response: Response,
    db: DBSession = Depends(get_db),
):
    limit_auth_request(db, "password-auth", client_ip(request), 10, 300)
    if user_by_email(db, data.email):
        raise HTTPException(409, EMAIL_IN_USE)
    db.rollback()
    user = User(
        name=data.name,
        email=data.email,
        password_hash=await password_work(request, hasher.hash, data.password),
    )
    db.add(user)
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(409, EMAIL_IN_USE) from None
    establish_session(db, user, response)
    account = UserOutput.model_validate(user)
    sent = await initial_verification(db, user)
    return RegistrationOutput(**account.model_dump(), verification_email_sent=sent)


@router.post("/api/auth/login", response_model=UserOutput)
async def login(
    data: Credentials,
    request: Request,
    response: Response,
    db: DBSession = Depends(get_db),
):
    limit_auth_request(db, "password-auth", client_ip(request), 10, 300)
    user = user_by_email(db, data.email)
    user_id = user.id if user and user.password_hash else None
    # Always verify a hash to reduce email enumeration via timing.
    password_hash = user.password_hash if user and user.password_hash else DUMMY_HASH
    db.rollback()
    valid = await password_work(request, verify_password, password_hash, data.password)
    if not valid or not user_id:
        raise HTTPException(401, "E-mail ou senha incorretos.")
    # An in-flight login must not create a session with the old password after reset.
    user = lock_user(db, user_id)
    if user is None or user.password_hash != password_hash:
        raise HTTPException(401, "E-mail ou senha incorretos.")
    establish_session(db, user, response)
    return user


@router.get("/api/auth/me", response_model=UserOutput)
async def me(account=Depends(read_account)):
    return account


@router.post("/api/auth/logout")
@inline_on_workers
def logout(request: Request, response: Response, db: DBSession = Depends(get_db)):
    raw = request.cookies.get(COOKIE, "")
    db.execute(
        delete(Session).where(
            Session.token_hash == hashlib.sha256(raw.encode()).hexdigest()
        )
    )
    db.commit()
    clear_session_cookie(response)
    return {"ok": True}


@router.post("/api/auth/resend-verification")
async def resend_verification(
    request: Request, user: User = Depends(session_user), db: DBSession = Depends(get_db)
):
    limit_auth_request(db, "resend-verification", client_ip(request), 8, 900)
    try:
        return {"sent": await send_verification(db, user)}
    except EmailDeliveryError:
        raise HTTPException(503, EMAIL_UNAVAILABLE) from None


@router.post("/api/auth/verify-email", response_model=UserOutput)
@inline_on_workers
def verify_email(
    data: AuthCodeInput,
    request: Request,
    user: User = Depends(session_user),
    db: DBSession = Depends(get_db),
):
    limit_auth_request(db, "verify-email", client_ip(request), 10, 300, target=user.id)
    key = auth_code_secret()
    account = lock_user(db, user.id)
    if account is None:
        raise HTTPException(400, INVALID_CODE)
    challenge = locked_code(db, VERIFY_EMAIL, user_id=account.id)
    accepted = check_code(db, challenge, data.code, key)
    accepted.attempts_remaining = 0
    if not account.email_verified:
        account.email_verified_at = now()
    db.commit()
    return account


async def send_recovery(scope, email: str):
    try:
        sender = email_sender()
        key = auth_code_secret()
        with database_session(scope) as db:
            user = user_by_email(db, email)
            if user is None or not user.password_hash:
                return
            account = lock_user(db, user.id)
            if account is None or not account.password_hash:
                return
            recipient = normalize_email(account.email)
            delivery = issue_code(db, account.id, RESET_PASSWORD, key)
        await send_account_email(sender, recipient, RESET_PASSWORD, delivery)
    except (EmailDeliveryError, HTTPException):
        return
    except SQLAlchemyError:
        logger.warning("Não foi possível preparar um e-mail de recuperação.")


async def schedule_worker_recovery(scope, email: str):
    scope["marai_context"].waitUntil(send_recovery(scope, email))


@router.post("/api/auth/forgot-password", status_code=202)
async def forgot_password(
    data: EmailInput,
    request: Request,
    background: BackgroundTasks,
    db: DBSession = Depends(get_db),
):
    limit_auth_request(db, "forgot-password", client_ip(request), 8, 900)
    # The public response has no account lookup or provider call on its path.
    delivery = schedule_worker_recovery if IS_WORKER else send_recovery
    background.add_task(delivery, request.scope, data.email)
    return {"ok": True}


@router.post("/api/auth/reset-password")
async def reset_password(
    data: PasswordResetInput,
    request: Request,
    response: Response,
    db: DBSession = Depends(get_db),
):
    limit_auth_request(db, "reset-password", client_ip(request), 10, 300, target=data.email)
    if data.password != data.password_confirmation:
        raise HTTPException(422, "As senhas precisam ser iguais.")
    key = auth_code_secret()
    challenge = locked_code(db, RESET_PASSWORD, email=data.email)
    accepted = check_code(db, challenge, data.code, key)
    user_id, code_id = accepted.user_id, accepted.id
    # Release the code row before the password work. Recheck its identity
    # after acquiring the user lock so a resend or concurrent reset wins.
    db.rollback()
    password_hash = await password_work(request, hasher.hash, data.password)
    user = lock_user(db, user_id)
    current = locked_code(db, RESET_PASSWORD, user_id=user_id) if user else None
    if user is None or not user.password_hash or current is None or current.id != code_id:
        raise HTTPException(400, INVALID_CODE)
    user.password_hash = password_hash
    # A successful reset also proves control of the mailbox, and revokes every old session.
    if not user.email_verified:
        user.email_verified_at = now()
    invalidate_codes(db, user.id)
    db.execute(delete(Session).where(Session.user_id == user.id))
    db.commit()
    clear_session_cookie(response)
    return {"ok": True}


@router.get("/api/auth/google")
async def google_login(request: Request):
    if not google_enabled:
        raise HTTPException(
            503,
            "O login Google precisa de GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET."
            + (" No Worker, configure também OAUTH_STATE_SECRET." if IS_WORKER else ""),
        )
    redirect_uri = settings.google_redirect_uri
    if IS_WORKER:
        redirect_uri = str(request.url_for("google_callback"))
    return await oauth.google.authorize_redirect(request, redirect_uri)


@router.get("/api/auth/google/callback")
async def google_callback(request: Request, db: DBSession = Depends(get_db)):
    if not google_enabled:
        raise HTTPException(503, "Login Google ainda não configurado.")
    frontend = "/" if IS_WORKER else settings.frontend_url.rstrip("/") + "/"
    try:
        token = await oauth.google.authorize_access_token(request)
        info = token["userinfo"]
        subject = info["sub"]
        if (
            info.get("email_verified") is not True
            or not isinstance(subject, str)
            or not 1 <= len(subject) <= 255
        ):
            raise ValueError()
        email = normalize_email(info["email"])
        authoritative = email.endswith("@gmail.com") or bool(info.get("hd"))
    except Exception:
        return RedirectResponse(frontend + "?auth_error=google")
    google_account = select(User, func.now()).where(User.google_sub == subject)
    user = db.scalar(google_account)
    created = False
    if not user:
        # Do not silently link an existing password account from an OAuth callback.
        if user_by_email(db, email):
            return RedirectResponse(frontend + "?auth_error=existing")
        user = User(
            name=(info.get("name") or "Amigo")[:80],
            email=email,
            google_sub=subject,
            email_verified_at=now() if authoritative else None,
        )
        db.add(user)
        try:
            db.commit()
            created = True
        except IntegrityError:
            db.rollback()
            user = db.scalar(google_account)
            if user is None:
                return RedirectResponse(frontend + "?auth_error=existing")
    if not created:
        user = lock_user(db, user.id)
        if user is None:
            return RedirectResponse(frontend + "?auth_error=google")
        if (
            not user.email_verified
            and not user.password_hash
            and authoritative
            and normalize_email(user.email) == email
        ):
            user.email_verified_at = now()
            invalidate_codes(db, user.id, VERIFY_EMAIL)
    response = RedirectResponse(frontend)
    establish_session(db, user, response)
    if created and not user.email_verified:
        await initial_verification(db, user)
    return response
