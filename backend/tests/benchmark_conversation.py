"""Repeatable local benchmark. Operators, database records and upstream responses are synthetic."""

import argparse
import cProfile
import pstats
import asyncio
import base64
import hashlib
import io
import json
import os
from pathlib import Path
from statistics import median, quantiles
import sys
from tempfile import TemporaryDirectory
from time import perf_counter, process_time
import tracemalloc
import wave

import httpx
import respx
from sqlalchemy import event, insert


def ms(seconds):
    return round(seconds * 1000, 2)


def percentile(samples):
    return round(quantiles(samples, n=100, method="inclusive")[94], 2)


class MockSpeechStream(httpx.AsyncByteStream):
    async def __aiter__(self):
        for value in self.chunks:
            await asyncio.sleep(0.040)
            yield value


async def benchmark(samples, profile_cpu):
    from app.config import settings
    from app.database import Base, engine, SessionLocal
    from app.main import app
    from app.models import Character, Conversation, Message, Session, User, now
    from app.repositories import character_data
    from app.schemas import CharacterInput
    from app.services import safety

    boot_ms = ms(perf_counter() - STARTED)
    Base.metadata.create_all(engine)
    secret = hashlib.sha256(b"localhost-benchmark").hexdigest()
    audio = base64.b64encode(bytes(16000)).decode()
    marks = [{"start_time": 80, "end_time": 200, "value": "Hello"},
             {"start_time": 220, "end_time": 450, "value": "friend!"}]
    response_text = "Hello friend!"
    active = {}
    audio_out = io.BytesIO()
    with wave.open(audio_out, "wb") as wav:
        wav.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        wav.writeframes(bytes(64_000))
    recording = audio_out.getvalue()

    @event.listens_for(engine, "checkout")
    def checkout(*unused):
        if active:
            active["checkouts"] += 1

    @event.listens_for(engine, "before_cursor_execute")
    def before_sql(*unused):
        if active:
            active["sql"] += 1
            active["sql_started"] = perf_counter()

    @event.listens_for(engine, "after_cursor_execute")
    def after_sql(_conn, _cursor, statement, *unused):
        if active:
            elapsed = perf_counter() - active.pop("sql_started")
            active["sql_time"] += elapsed
            if statement.lstrip().startswith("SELECT") and "FROM sessions JOIN users" in statement:
                active["auth_sql"] += elapsed

    def seed(size, n, *, legacy=False):
        user_id = f"user-{size}-{n}"
        conv_id = f"conv-{size}-{n}"
        character_id = "char-" + conv_id
        user = User(id=user_id, name="Test", email=f"{user_id}@example.test", email_verified_at=now())
        token = secret + user_id
        from datetime import timedelta
        with SessionLocal() as db:
            db.add(user)
            db.flush()
            data = CharacterInput(name="Local friend")
            char = Character(id=character_id, user_id=user_id, name=data.name,
                             appearance=data.appearance.model_dump(), persona=data.persona.model_dump(), voice=data.voice)
            db.add(Session(token_hash=hashlib.sha256(token.encode()).hexdigest(),
                           user_id=user_id, expires_at=now() + timedelta(hours=1)))
            db.add(char)
            db.flush()
            conv = Conversation(id=conv_id, user_id=user_id, character_id=character_id,
                                snapshot=character_data(char), language="en", level="B1", scene="park", title="History",
                                version=size // 2, summary="Previous topics include concerts and music." if size > 40 else "",
                                summary_count=size - 20 if size > 40 else 0)
            if hasattr(safety, "profile_approval") and not legacy:
                conv.profile_approval = safety.profile_approval(char.id, safety.profile_text(conv.snapshot))
                if conv.summary:
                    conv.summary_approval = safety.memory_approval(conv.id, conv.summary_count, conv.summary)
            db.add(conv)
            db.flush()
            if size:
                db.execute(insert(Message), [
                    {"conversation_id": conv_id, "role": "assistant" if i % 2 else "user",
                     "content": f"Ordinary conversation line {i:04d} about weekend music and concerts.",
                     "sequence": i, "provider": "gemini" if i % 2 else "user"} for i in range(size)
                ])
            db.commit()
        return conv_id, token

    async def llm(request):
        content = json.loads(request.content)
        purpose = "generation"
        if "classifier" in content["systemInstruction"]["parts"][0]["text"]:
            payload = json.loads(content["contents"][0]["parts"][0]["text"])
            purpose = payload["direction"]
            if purpose == "output" and not payload["context"]:
                purpose = "standalone_output"
            result = json.dumps({"blocked": False, "speech_blocked": False})
        elif "Summarize conversation facts" in content["systemInstruction"]["parts"][0]["text"]:
            purpose = "summary"
            result = "Previous topics include music and concerts."
        else:
            result = response_text
        active["calls"][purpose] = active["calls"].get(purpose, 0) + 1
        active["ai_bytes"] += len(request.content)
        start = perf_counter()
        await asyncio.sleep(0.070 if purpose == "generation" else 0.035)
        active["upstream_ms"][purpose] = ms(perf_counter() - start)
        # Usage numbers are a fixed fixture, not an estimate of any real tokenizer.
        return httpx.Response(200, json={
            "candidates": [{"content": {"parts": [{"text": result}]}}],
            "usageMetadata": {"promptTokenCount": 1, "candidatesTokenCount": 1},
        })

    async def speech(request):
        active["calls"]["speechify"] = 1
        active["speech_sent"] = perf_counter()
        if request.url.path.endswith("with-timestamps"):
            stream = MockSpeechStream()
            stream.chunks = [
                ("event: speech.chunk\ndata: " +
                 json.dumps({"type": "speech.chunk", "audio": audio, "speech_marks": marks}) + "\n\n").encode(),
                b"event: speech.done\ndata: {\"type\":\"speech.done\"}\n\n",
            ]
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, stream=stream)
        await asyncio.sleep(0.080)
        return httpx.Response(200, json={"audio_data": audio, "speech_marks": {"chunks": marks}})

    async def stt(request):
        active["calls"]["stt"] = 1
        start = perf_counter()
        await asyncio.sleep(0.080)
        active["upstream_ms"]["stt"] = ms(perf_counter() - start)
        return httpx.Response(200, json={"text": "I enjoyed the music.", "duration": 2.0, "segments": []})

    async def observed_app(scope, receive, send):
        async def measured(message):
            if (message["type"] == "http.response.body" and message.get("body") and
                    scope["path"].endswith("/speech") and "first_audio" not in active):
                active["first_audio"] = perf_counter()
            await send(message)
        await app(scope, receive, measured)

    async def one(client, size, n, *, profile=False, audio_input=False, legacy=False):
        conv_id, token = seed(size, n, legacy=legacy)
        url = f"/api/conversations/{conv_id}"
        cookies = {"Cookie": "marai_session=" + token}
        if profile:
            tracemalloc.start()
        active.update(sql=0, sql_time=0.0, auth_sql=0.0, checkouts=0, ai_bytes=0, calls={}, upstream_ms={})
        start, cpu_start = perf_counter(), process_time()
        if audio_input:
            response = await client.post(url + "/transcribe", headers=cookies,
                                         files={"audio": ("recording.wav", recording, "audio/wav")})
            assert response.status_code == 200, (response.status_code, response.text[:150])
        turning = perf_counter()
        turn = await client.post(url + "/turn?incremental=true", headers=cookies, json={
            "action": "message", "text": "I enjoyed the music.", "expected_version": size // 2, "request_id": f"benchmark-{size}-{n}",
        })
        assert turn.status_code == 200, (turn.status_code, turn.text[:150])
        turn_ms = ms(perf_counter() - turning)
        voice = await client.post(url + f"/messages/{turn.json()['messages'][-1]['id']}/speech",
                                  headers={**cookies, "Accept": "application/x-ndjson"})
        assert voice.status_code == 200, (voice.status_code, voice.text[:150])
        cpu_ms = ms(process_time() - cpu_start)
        total_ms = ms(perf_counter() - start)
        if profile:
            peak = tracemalloc.get_traced_memory()[1]
            tracemalloc.stop()
        else:
            peak = None
        result = {
            "wall_ms": total_ms, "cpu_ms": cpu_ms, "turn_ms": turn_ms,
            "first_audio_ms": ms(active["first_audio"] - start),
            "speech_first_ms": ms(active["first_audio"] - active["speech_sent"]),
            "sql_count": active["sql"], "checkouts": active["checkouts"],
            "sql_ms": ms(active["sql_time"]), "auth_sql_ms": ms(active["auth_sql"]),
            "turn_bytes": len(turn.content), "speech_bytes": len(voice.content),
            "ai_payload_bytes": active["ai_bytes"], "calls": active["calls"], "upstream_ms": active["upstream_ms"],
            "traced_peak_bytes": peak,
        }
        if audio_input:
            result.update(transcription_ms=ms(turning - start), uploaded_audio_bytes=len(recording))
        active.clear()
        return result

    groups = {}
    with respx.mock(assert_all_called=False) as mock:
        mock.post(f"https://generativelanguage.googleapis.com/v1beta/models/{settings.gemini_model}:generateContent").mock(side_effect=llm)
        mock.post("https://api.speechify.ai/v1/audio/speech").mock(side_effect=speech)
        mock.post("https://api.speechify.ai/v1/audio/stream/with-timestamps").mock(side_effect=speech)
        mock.post("https://api.groq.com/openai/v1/audio/transcriptions").mock(side_effect=stt)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=observed_app), base_url="http://localhost") as client:
            cold = await one(client, 10, "cold", legacy=True)
            for size in (10, 100, 1000):
                runs = [await one(client, size, i) for i in range(samples)]
                allocation = await one(client, size, "memory", profile=True)
                result = {key: median(r[key] for r in runs) for key, value in runs[0].items() if isinstance(value, (int, float))}
                result.update(
                    cpu_mean_ms=round(sum(r["cpu_ms"] for r in runs) / samples, 2),
                    wall_p95_ms=percentile([r["wall_ms"] for r in runs]),
                    first_audio_p95_ms=percentile([r["first_audio_ms"] for r in runs]),
                    traced_peak_bytes=allocation["traced_peak_bytes"],
                    calls=runs[0]["calls"],
                    upstream_ms=runs[0]["upstream_ms"],
                )
                groups[str(size)] = result
            audio_input = await one(client, 10, "audio", audio_input=True)
    profile = {}
    if profile_cpu:
        with respx.mock(assert_all_called=False) as mock:
            mock.post(f"https://generativelanguage.googleapis.com/v1beta/models/{settings.gemini_model}:generateContent").mock(side_effect=llm)
            mock.post("https://api.speechify.ai/v1/audio/speech").mock(side_effect=speech)
            mock.post("https://api.speechify.ai/v1/audio/stream/with-timestamps").mock(side_effect=speech)
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=observed_app), base_url="http://localhost") as client:
                profiler = cProfile.Profile(timer=process_time)
                with profiler:
                    await one(client, 1000, "cpu-profile")
                ranked = sorted(pstats.Stats(profiler).stats.items(), key=lambda entry: entry[1][2], reverse=True)
                profile = {f"{Path(key[0]).name}:{key[2]}": ms(value[2]) for key, value in ranked[:12]}
    engine.dispose()
    return {"cpu_profile": profile, "samples": samples, "import_ms": boot_ms, "first_request": cold, "histories": groups, "audio_input": audio_input}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("backend", type=Path, nargs="?", default=Path(__file__).resolve().parents[1])
    parser.add_argument("--samples", type=int, default=12)
    parser.add_argument("--profile", action="store_true")
    options = parser.parse_args()
    if options.samples < 2:
        parser.error("--samples must be at least 2")
    sys.path.insert(0, str(options.backend.resolve()))
    with TemporaryDirectory(prefix="marai-benchmark-db-") as tmp:
        os.environ.update(
            DATABASE_URL="sqlite:///" + (Path(tmp) / "benchmark.sqlite").as_posix(),
            OAUTH_STATE_SECRET="benchmark-only",
            GEMINI_API_KEY="simulated",
            GROQ_API_KEY="simulated",
            SPEECHIFY_API_KEY="simulated",
            TTS_PROVIDER="speechify",
            GEMINI_MODEL="gemini-3.5-flash-lite",
            GENERATION_PROVIDER="gemini", MODERATION_PROVIDER="gemini", SUMMARY_PROVIDER="gemini",
            GEMINI_MODERATION_MODEL="", GEMINI_SUMMARY_MODEL="", DIAGNOSTICS_SAMPLE_PERCENT="0",
        )
        STARTED = perf_counter()
        try:
            print(json.dumps(asyncio.run(benchmark(options.samples, options.profile)), indent=2))
        finally:
            from app.database import engine
            engine.dispose()
