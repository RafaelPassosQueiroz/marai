from contextlib import aclosing
"""HTTPS speech synthesis for Python Workers."""

import base64
import asyncio
import codecs
import json
import re
from html import escape, unescape
from math import isfinite

import httpx

from ..config import settings
from ..diagnostics import count, stage

ENDPOINT = "https://api.speechify.ai/v1/audio"
MODEL = "simba-3.5"
OUTPUT_FORMAT = "mp3_24000_64"
_BASE64 = re.compile(r"[A-Za-z0-9+/]+={0,2}")
VOICES = {
    "en": ("en-US", "wyatt_32", "harper_32"),
    "es": ("es-ES", "guille", "vega"),
    "fr": ("fr-FR", "romain-agent", "isabelle-agent"),
    "de": ("de-DE", "henrik-agent", "runa-agent"),
    "it": ("it-IT", "daniele-agent", "benedetta-agent"),
    "pt": ("pt-BR", "fabio-agent", "leticia-agent"),
    "ja": ("ja-JP", "saku", "tsumugi"),
}


def word_timings(words):
    return [
        {
            "start": word["start_time"] / 1000,
            "end": word["end_time"] / 1000,
            "text": unescape(word["value"]),
        }
        for word in words
        if word.get("value")
    ]


def synthesis_request(text, language, gender, level):
    locale, male, female = VOICES[language]
    voice = female if gender == "female" else male
    rate = "-18%" if level == "A1" else "-10%" if level == "A2" else "+0%"
    return {
        "input": f'<speak><prosody rate="{rate}">{escape(text, quote=False)}</prosody></speak>',
        "language": locale,
        "model": MODEL,
        "voice_id": voice,
        "output_format": OUTPUT_FORMAT,
    }


async def _sse_data(response, max_bytes):
    # The Pyodide fetch transport can yield memoryviews. The incremental
    # decoder handles them and keeps Unicode split across network chunks.
    decoder = codecs.getincrementaldecoder("utf-8")()
    pending = ""
    received = 0
    event_name = ""
    data = []
    async for chunk in response.aiter_bytes():
        received += len(chunk)
        if received > max_bytes:
            raise ValueError("Speech stream exceeded limit")
        count("external_response_bytes", len(chunk))
        *lines, tail = decoder.decode(chunk).split("\n")
        if not lines:
            pending += tail
            continue
        lines[0] = pending + lines[0]
        pending = tail
        for line in lines:
            line = line.rstrip("\r")
            if line.startswith("event:"):
                event_name = line[6:].strip()
            elif line.startswith("data:"):
                data.append(line[5:].strip())
            elif not line:
                if data:
                    event = json.loads("\n".join(data))
                    yield event_name or event.get("type"), event
                event_name, data = "", []


def speech_credentials():
    from .ai_resources import candidates
    return candidates("speechify")


async def speechify_chunks(text, language, gender, level):
    from .ai_resources import capacity as reserve, Exhausted
    for key, own in speech_credentials():
        started = False
        try:
            async with reserve("speechify", "simba-3.5", key, own, chars=len(text)):
                async with aclosing(_chunks(text, language, gender, level, key)) as stream:
                    async for event in stream:
                        started = started or bool(event.get("audio"))
                        yield event
            return
        except Exhausted:
            if not own:
                raise ValueError("Voice capacity unavailable") from None
        except httpx.HTTPStatusError as exc:
            if started or not own or exc.response.status_code not in (401, 402, 429, 502, 503):
                raise
    raise ValueError("Voice unavailable")


async def _chunks(text, language, gender, level, key):
    """Yield approved speech and word timings without decoding upstream audio."""
    payload = synthesis_request(text, language, gender, level)
    audio_limit = 4 * ((settings.max_audio_bytes + 2) // 3)
    observed_audio, observed_words, last_start = 0, 0, 0.0
    async with (asyncio.timeout(60), httpx.AsyncClient(
        headers={"Authorization": f"Bearer {key}"},
        timeout=httpx.Timeout(60, connect=8), follow_redirects=False,
    ) as client):
        count("calls.speechify.stream")
        with stage("speechify_headers"):
            context = client.stream("POST", f"{ENDPOINT}/stream/with-timestamps", json=payload)
            response = await context.__aenter__()
        try:
            count("external_request_bytes", int(response.request.headers.get("content-length", 0)))
            response.raise_for_status()
            if "text/event-stream" not in response.headers.get("content-type", ""):
                raise ValueError("Invalid speech stream content type")
            async for event, payload in _sse_data(response, audio_limit + 512_000):
                if event == "speech.error":
                    raise ValueError("Speechify reported a synthesis failure")
                if event == "speech.done":
                    if observed_audio:
                        yield {"type": "done"}
                        return
                    break
                if event != "speech.chunk":
                    continue
                audio = payload.get("audio") or ""
                if audio and (not isinstance(audio, str) or len(audio) % 4 or not _BASE64.fullmatch(audio)):
                    raise ValueError("Invalid audio fragment")
                observed_audio += len(audio)
                if observed_audio > audio_limit:
                    raise ValueError("Speech stream exceeded audio limit")
                timings = []
                try:
                    for timing in word_timings(payload.get("speech_marks") or []):
                        start, end = timing["start"], timing["end"]
                        if not (isfinite(start) and isfinite(end) and last_start <= start <= end):
                            raise ValueError("Invalid speech timings")
                        last_start = start
                        timings.append(timing)
                    observed_words += len(timings)
                    if observed_words > 8000:
                        raise ValueError("Too many speech timings")
                except (KeyError, TypeError, AttributeError, ValueError):
                    # Keep playback available and let the client fall back to text
                    # after playback when authentic timing cannot be established.
                    yield {"type": "timings-invalid"}
                    timings = []
                if audio or timings:
                    yield {"type": "chunk", "audio": audio, "timings": timings}
        finally:
            await context.__aexit__(None, None, None)
    raise ValueError("Incomplete audio stream")


async def stream_speech(client, payload):
    # The streaming API supports longer messages and reports absolute timings.
    audio, timings = bytearray(), []
    event = ""
    async with client.stream("POST", f"{ENDPOINT}/stream/with-timestamps", json=payload) as response:
        response.raise_for_status()
        async for line in response.aiter_lines():
            if line.startswith("event:"):
                event = line[6:].strip()
            elif line.startswith("data:"):
                if event == "speech.chunk":
                    chunk = json.loads(line[5:])
                    if chunk.get("audio"):
                        audio.extend(base64.b64decode(chunk["audio"], validate=True))
                    timings.extend(word_timings(chunk.get("speech_marks") or []))
                elif event == "speech.done":
                    return base64.b64encode(audio).decode("ascii"), timings
                elif event == "speech.error":
                    break
    raise ValueError("Incomplete audio stream")


async def speechify_speech(text, language, gender, level):
    from .ai_resources import capacity as reserve, Exhausted
    for key, own in speech_credentials():
        try:
            async with reserve("speechify", "simba-3.5", key, own, chars=len(text)):
                return await _batch(text, language, gender, level, key)
        except Exhausted:
            if not own:
                raise ValueError("Voice capacity unavailable") from None
        except httpx.HTTPStatusError as exc:
            if not own or exc.response.status_code not in (401, 402, 429, 502, 503):
                raise
    raise ValueError("Voice unavailable")


async def _batch(text, language, gender, level, key):
    payload = synthesis_request(text, language, gender, level)
    async with httpx.AsyncClient(
        headers={"Authorization": f"Bearer {key}"},
        timeout=httpx.Timeout(60, connect=8), follow_redirects=False,
    ) as client:
        count("calls.speechify.batch")
        if len(text) <= 2000:
            response = await client.post(f"{ENDPOINT}/speech", json=payload)
            response.raise_for_status()
            data = response.json()
            audio = data["audio_data"]
            timings = word_timings((data.get("speech_marks") or {}).get("chunks") or [])
        else:
            audio, timings = await stream_speech(client, payload)
    if not audio:
        raise ValueError("Empty audio")
    return {
        "audio": audio,
        "mime": "audio/mpeg",
        "timings": timings,
        "provider": "speechify",
        "voice": payload["voice_id"],
    }
