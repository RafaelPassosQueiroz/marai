"""Single-statement, request-scoped reads for the authenticated landing page."""

from collections import namedtuple
import json

from fastapi import Depends, HTTPException, Request
from sqlalchemy import and_, bindparam, delete, func, select

from .config import IS_WORKER
from .database import get_db
from .diagnostics import count, stage
from .models import Character, Conversation, Session, User
from .repositories import character_data, conversation_data
from .security import session_digest


_token = bindparam("token_hash")
_expired = Session.expires_at <= func.now()
_verified = User.email_verified_at.is_not(None)
_session = select(_expired, _verified).select_from(Session).join(User).where(Session.token_hash == _token)
_me = _session.add_columns(User.id, User.name, User.email)
_conversation_columns = (
    Conversation.id, Conversation.title, Conversation.character_id, Conversation.snapshot,
    Conversation.language, Conversation.level, Conversation.scene,
    Conversation.created_at, Conversation.updated_at, Conversation.version,
)
_character_columns = (Character.id, Character.name, Character.appearance, Character.persona, Character.voice)
_ConversationHeader = namedtuple("ConversationHeader", [column.key for column in _conversation_columns])
_CharacterHeader = namedtuple("CharacterHeader", [column.key for column in _character_columns])


def _owned_list(model, columns, order):
    # The outer join distinguishes an empty account from an invalid session.
    return (_session.add_columns(*columns)
            .outerjoin(model, and_(model.user_id == User.id, _verified, ~_expired))
            .order_by(order.desc()))


_conversations_query = _owned_list(Conversation, _conversation_columns, Conversation.updated_at)
_characters_query = _owned_list(Character, _character_columns, Character.created_at)
_purge = delete(Session).where(Session.token_hash == _token, _expired)


def _check_access(rows, *, verified_required):
    if not rows:
        raise HTTPException(401, "Entre na sua conta para continuar.")
    expired, verified = rows[0][:2]
    if expired:
        raise HTTPException(401, "Sua sessão expirou. Entre novamente.")
    if verified_required and not verified:
        raise HTTPException(403, "Confirme seu e-mail para acessar o Marai.")


def _account(rows):
    _check_access(rows, verified_required=False)
    _, verified, user_id, name, email = rows[0]
    return {"id": user_id, "name": name, "email": email, "email_verified": verified}


def _headers(rows, record):
    _check_access(rows, verified_required=True)
    for row in rows:
        if row[2] is not None:
            yield record(*row[2:])


def _json(value):
    # asyncpg returns JSON as text, SQLAlchemy's JSON type decodes it locally.
    return json.loads(value) if isinstance(value, str) else value


def _conversations(rows):
    return [conversation_data(item._replace(snapshot=_json(item.snapshot)), False)
            for item in _headers(rows, _ConversationHeader)]


def _characters(rows):
    return [character_data(item._replace(appearance=_json(item.appearance), persona=_json(item.persona)))
            for item in _headers(rows, _CharacterHeader)]


if IS_WORKER:
    import asyncio
    import asyncpg
    from sqlalchemy.dialects.postgresql import dialect

    # Compile static SQL once. The token is always a bound wire parameter.
    _dialect = dialect(paramstyle="numeric_dollar")
    _delete_expired = str(_purge.compile(dialect=_dialect))
    _transport_errors = (OSError, asyncpg.PostgresConnectionError)
    _unavailable = _transport_errors + (TimeoutError, asyncpg.CannotConnectNowError,
                                        asyncpg.TooManyConnectionsError, asyncpg.AdminShutdownError,
                                        asyncpg.CrashShutdownError)

    async def _fetch_once(binding, sql, token):
        # The socket belongs to this invocation. The SELECT runs in autocommit.
        with stage("db_connect"):
            conn = await asyncpg.connect(
                host=binding.host, port=int(binding.port), user=binding.user,
                password=binding.password, database=binding.database, ssl=False,
                statement_cache_size=0,
            )
        try:
            count("db_checkouts")
            with stage("sql"):
                count("sql")
                rows = await conn.fetch(sql, token)
            if rows and rows[0][0]:
                # Compare expiry again. Concurrent logout or cleanup is harmless.
                count("sql")
                await conn.execute(_delete_expired, token)
            return rows
        finally:
            if not conn.is_closed():
                try:
                    await conn.close(timeout=1)
                except _transport_errors:
                    conn.terminate()

    def _endpoint(statement, present):
        sql = str(statement.compile(dialect=_dialect))

        async def read(request: Request):
            from .services.durable_resources import authenticate, enabled
            if enabled(request.scope):
                async for db in get_db(request):
                    await authenticate(request, db)
            token = session_digest(request)
            binding = request.scope["env"].HYPERDRIVE
            try:
                async with asyncio.timeout(10):
                    try:
                        rows = await _fetch_once(binding, sql, token)
                    except _transport_errors:
                        count("db_read_retry")
                        rows = await _fetch_once(binding, sql, token)
            except _unavailable:
                count("db_unavailable")
                raise HTTPException(503, "Banco de dados indisponível.",
                                    headers={"Retry-After": "2"}) from None
            return present(rows)

        return read
else:
    def _endpoint(statement, present):
        async def read(request: Request, db=Depends(get_db)):
            from .services.durable_resources import authenticate, enabled
            if enabled(request.scope):
                await authenticate(request, db)
            token = session_digest(request)
            rows = db.execute(statement, {"token_hash": token}).all()
            if rows and rows[0][0]:
                db.execute(_purge, {"token_hash": token})
                db.commit()
            else:
                db.rollback()
            return present(rows)

        return read


read_account = _endpoint(_me, _account)
read_conversations = _endpoint(_conversations_query, _conversations)
read_characters = _endpoint(_characters_query, _characters)
