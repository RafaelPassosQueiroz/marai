import asyncio
import base64
import io
import wave
from math import isfinite
import httpx
from fastapi import HTTPException
from ..config import IS_WORKER, settings
from ..diagnostics import count, stage, timed, ai_attempt
from .dialogue import LANGUAGES
from .speechify import speechify_speech
from .providers import retry_after

GEMINI_INTERACTIONS = "https://generativelanguage.googleapis.com/v1beta/interactions"
VOICE_UNAVAILABLE = "A voz está indisponível. O texto foi salvo; você pode tentar ouvir novamente."
VOICES = {
    "en": ("en-US-GuyNeural", "en-US-JennyNeural"),
    "es": ("es-ES-AlvaroNeural", "es-ES-ElviraNeural"),
    "fr": ("fr-FR-HenriNeural", "fr-FR-DeniseNeural"),
    "de": ("de-DE-ConradNeural", "de-DE-KatjaNeural"),
    "it": ("it-IT-DiegoNeural", "it-IT-ElsaNeural"),
    "pt": ("pt-BR-AntonioNeural", "pt-BR-FranciscaNeural"),
    "ja": ("ja-JP-KeitaNeural", "ja-JP-NanamiNeural"),
}


@timed('transcription')
async def transcribe(data, filename: str, mime: str, language: str):
    from .ai_resources import candidates, capacity as reserve, Exhausted
    for attempt, (key, own) in enumerate(candidates("groq")):
        try:
            async with reserve("groq", settings.groq_stt_model, key, own):
                with ai_attempt('groq', 'transcription', fallback=attempt > 0):
                    return await _transcribe(data, filename, mime, language, key)
        except Exhausted as busy:
            if not own:
                raise HTTPException(429, "Aguarde para transcrever novamente.", headers={"Retry-After": str(busy.delay)})
        except httpx.HTTPStatusError as exc:
            if not own or exc.response.status_code not in (401, 402, 429, 502, 503):
                status = exc.response.status_code
                raise HTTPException(429 if status == 429 else 503, "Transcrição indisponível. Tente novamente.",
                                    headers={"Retry-After": str(retry_after(exc.response.headers.get("Retry-After")) or 60)} if status == 429 else None) from None
        if hasattr(data, "seek"):
            data.seek(0)
    raise HTTPException(503, "A transcrição está indisponível. Você pode responder por texto.")


async def _transcribe(data, filename, mime, language, key):
    count("calls.groq.transcribe")
    async with httpx.AsyncClient(timeout=httpx.Timeout(60, connect=8), follow_redirects=False) as client:
        try:
            with stage("groq_transcribe"):
                async with asyncio.timeout(60):
                    r = await client.post(
                        "https://api.groq.com/openai/v1/audio/transcriptions",
                        headers={"Authorization": f"Bearer {key}"},
                        files={"file": (filename, data, mime)},
                        data={"model": settings.groq_stt_model, "language": language,
                              "response_format": "verbose_json", "temperature": "0"},
                    )
        except (httpx.HTTPError, TimeoutError):
            raise HTTPException(
                503, "Falha de conexão ao transcrever. Tente novamente."
            ) from None
    count("external_request_bytes", int(r.request.headers.get("content-length", 0)))
    count("external_response_bytes", len(r.content))
    r.raise_for_status()
    try:
        body = r.json()
        duration = body.get("duration", 0)
        if not isinstance(duration, (int, float)) or not isfinite(duration) or duration < 0:
            raise ValueError()
        text = body.get("text", "").strip()
        segments = body.get("segments", [])
        no_speech = segments and all(s.get("no_speech_prob", 0) > 0.8 for s in segments)
    except (AttributeError, TypeError, ValueError):
        raise HTTPException(502, "O serviço de transcrição retornou um resultado inválido.") from None
    if duration > settings.max_audio_seconds + 2:
        raise HTTPException(413, "A gravação ultrapassou o limite de duração.")
    if not text or no_speech:
        raise HTTPException(
            422,
            "Não identifiquei fala nesse áudio. Grave novamente em um lugar mais silencioso.",
        )
    return text


async def edge_speech(text, language, gender, level):
    import edge_tts

    voice = VOICES[language][gender == "female"]
    rate = "-18%" if level == "A1" else "-10%" if level == "A2" else "+0%"
    audio, timings = bytearray(), []
    communicate = edge_tts.Communicate(text, voice, rate=rate, boundary="WordBoundary")
    async for chunk in communicate.stream():
        if chunk["type"] == "audio":
            audio.extend(chunk["data"])
        elif chunk["type"] == "WordBoundary":
            timings.append(
                {
                    "start": chunk["offset"] / 10_000_000,
                    "end": (chunk["offset"] + chunk["duration"]) / 10_000_000,
                    "text": chunk["text"],
                }
            )
    if not audio:
        raise ValueError("empty audio")
    return {
        "audio": base64.b64encode(audio).decode(),
        "mime": "audio/mpeg",
        "timings": timings,
        "provider": "edge",
        "voice": voice,
    }


def _model_output(payload):
    for step in payload["steps"]:
        if step["type"] == "model_output":
            yield from step["content"]


async def _gemini_word_timings(client: httpx.AsyncClient, encoded_audio: str):
    max_encoded_bytes = 4 * ((settings.max_audio_bytes + 2) // 3)
    if len(encoded_audio) > max_encoded_bytes:
        return []
    try:
        audio = base64.b64decode(encoded_audio, validate=True)
        if len(audio) > settings.max_audio_bytes:
            return []
        duration = audio_duration(audio, "audio/wav")
        if not duration:
            return []
        response = await client.post(
            GEMINI_INTERACTIONS,
            timeout=12,
            json={
                "model": "models/gemini-3.5-transcribe",
                "store": False,
                "input": [{"type": "audio", "mime_type": "audio/wav", "data": encoded_audio}],
                "generation_config": {
                    "transcription_config": {
                        "mode": {"type": "verbatim", "timestamp_granularities": ["word"]},
                    },
                },
            },
        )
        response.raise_for_status()
        timings = []
        previous_start = 0.0
        for part in _model_output(response.json()):
            if part["type"] != "text":
                continue
            for word in part.get("annotations") or []:
                if word["type"] != "word_info":
                    continue
                text = word["text"]
                start, end = word["start_offset"], word["end_offset"]
                if not all(isinstance(offset, str) and offset.endswith("s") for offset in (start, end)):
                    return []
                start, end = float(start[:-1]), float(end[:-1])
                if not isinstance(text, str) or not text.strip() or not previous_start <= start < end <= duration:
                    return []
                timings.append({"start": start, "end": end, "text": text})
                previous_start = start
        return timings
    except (httpx.HTTPError, HTTPException, KeyError, TypeError, ValueError):
        return []


async def gemini_speech(text, language, gender, level):
    voice = "Charon" if gender == "male" else "Kore"
    pace = {
        "A1": "slowly and clearly",
        "A2": "slightly slower than a natural conversation, with clear diction",
    }.get(level, "at a natural conversational pace")
    async with httpx.AsyncClient(
        timeout=70, headers={"x-goog-api-key": settings.gemini_api_key}
    ) as client:
        r = await client.post(
            GEMINI_INTERACTIONS,
            json={
                "model": settings.gemini_tts_model,
                "store": False,
                "input": [
                    {
                        "type": "user_input",
                        "content": [
                            {
                                "type": "text",
                                "text": text,
                                "annotations": [
                                    {
                                        "type": "speech_metadata",
                                        "style": f"Speaking {LANGUAGES[language]} {pace}.",
                                    }
                                ],
                            }
                        ],
                    }
                ],
                "response_format": {"type": "audio", "mime_type": "audio/wav"},
                "generation_config": {"speech_config": [{"voice": voice}]},
            },
        )
        r.raise_for_status()
        audio = None
        for part in _model_output(r.json()):
            if part["type"] == "audio":
                audio = part["data"]
        if not isinstance(audio, str) or not audio:
            raise ValueError("Gemini did not return WAV audio")
        timings = await _gemini_word_timings(client, audio)
    return {
        "audio": audio,
        "mime": "audio/wav",
        "timings": timings,
        "provider": "gemini",
        "voice": voice,
    }


async def synthesize(text, language, gender, level):
    from .ai_resources import Exhausted, personal, capacity as reserve
    own_voice = personal("speechify")
    if (not own_voice and settings.tts_provider == "gemini" and settings.gemini_api_key
            and (not IS_WORKER or {settings.gemini_tts_model, "gemini-3.5-transcribe"} <= set(settings.ai_shared_models.get("gemini", [])))):
        try:
            async with reserve("gemini", settings.gemini_tts_model, settings.gemini_api_key, False, chars=len(text)):
                return await gemini_speech(text, language, gender, level)
        except (Exhausted, httpx.HTTPError, KeyError, TypeError, ValueError):
            pass
    try:
        fallback = (
            speechify_speech
            if own_voice or IS_WORKER or settings.tts_provider == "speechify"
            else edge_speech
        )
        return await asyncio.wait_for(
            fallback(text, language, gender, level), timeout=60
        )
    except Exception:
        raise HTTPException(503, VOICE_UNAVAILABLE) from None


def audio_duration(data, mime: str):
    file = io.BytesIO(data) if isinstance(data, bytes) else data
    if mime in ("audio/wav", "audio/x-wav"):
        try:
            with wave.open(file, "rb") as audio:
                return audio.getnframes() / audio.getframerate()
        except (wave.Error, EOFError):
            raise HTTPException(422, "Arquivo de áudio inválido.")
    try:
        from mutagen import File as AudioFile
        audio = AudioFile(file)
        return audio.info.length if audio else None
    except Exception:
        return None
