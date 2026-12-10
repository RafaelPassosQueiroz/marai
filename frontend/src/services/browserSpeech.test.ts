// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { browserLocales, prepareBrowserSpeech, type BrowserSpeechEvents } from './browserSpeech';
import type { Language } from '../models/types';

class Utterance {
    voice: SpeechSynthesisVoice | null = null;
    lang = '';
    rate = 1;
    onstart: (() => void) | null = null;
    onboundary: ((event: Partial<SpeechSynthesisEvent>) => void) | null = null;
    onend: (() => void) | null = null;
    onerror: ((event: { error: string }) => void) | null = null;
    constructor(public text: string) {}
}

class Engine extends EventTarget {
    utterance!: Utterance;
    paused = false;
    voices = Object.values(browserLocales).map(lang => ({ lang, name: lang, localService: true, default: true }) as SpeechSynthesisVoice);
    getVoices = vi.fn(() => this.voices);
    speak = vi.fn((utterance: Utterance) => { this.utterance = utterance; });
    cancel = vi.fn();
    pause = vi.fn(() => { this.paused = true; });
    resume = vi.fn(() => { this.paused = false; });
}

let engine: Engine;
let events: BrowserSpeechEvents;
beforeEach(() => {
    engine = new Engine();
    events = { start: vi.fn(), progress: vi.fn(), end: vi.fn(), error: vi.fn() };
    vi.stubGlobal('speechSynthesis', engine);
    vi.stubGlobal('SpeechSynthesisUtterance', Utterance);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each(Object.keys(browserLocales) as Language[])('supports available %s voices and preserves the level rate', async language => {
    const factory = await prepareBrowserSpeech(language, new AbortController().signal);
    expect(factory).not.toBeNull();
    const player = factory!('Hello.', 'A1', events);
    expect(engine.speak).not.toHaveBeenCalled();
    player.start();
    expect(engine.utterance.lang).toBe(browserLocales[language]);
    expect(engine.utterance.voice?.lang).toBe(browserLocales[language]);
    expect(engine.utterance.rate).toBe(.82);
    player.cancel();
});

it('prefers the exact locale and a local voice when available', async () => {
    engine.voices = [
        { lang: 'pt-PT', localService: true, default: true, name: 'Portuguese' },
        { lang: 'pt-BR', localService: false, default: true, name: 'Remote' },
        { lang: 'pt-BR', localService: true, default: false, name: 'Local' },
    ] as SpeechSynthesisVoice[];
    const factory = await prepareBrowserSpeech('pt', new AbortController().signal);
    const player = factory!('Olá.', 'A2', events);
    player.start();
    expect(engine.utterance.voice?.name).toBe('Local');
    expect(engine.utterance.rate).toBe(.9);
    player.cancel();
});

it('reuses the prepared voice across messages and prefers recognizable gender among equivalent local voices', async () => {
    engine.voices = [
        { lang: 'en-US', localService: true, default: true, name: 'Microsoft David' },
        { lang: 'en-US', localService: true, default: false, name: 'Microsoft Zira' },
    ] as SpeechSynthesisVoice[];
    const factory = await prepareBrowserSpeech('en', new AbortController().signal, 'female');
    const lookups = engine.getVoices.mock.calls.length;
    for (const text of ['First.', 'Second.', 'Third.']) {
        const player = factory!(text, 'B1', events);
        player.start();
        expect(engine.utterance.voice?.name).toBe('Microsoft Zira');
        player.cancel();
    }
    expect(engine.getVoices).toHaveBeenCalledTimes(lookups);
});

it('reveals only real word boundaries, and complete sentences only after their end', async () => {
    const text = 'Hello friend. Another day.';
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!(text, 'B1', events);
    player.start();
    const first = engine.utterance;
    first.onboundary?.({ name: 'word', charIndex: 0, charLength: 5 });
    expect(events.progress).not.toHaveBeenCalled();
    first.onstart?.();
    first.onboundary?.({ name: 'word', charIndex: 0, charLength: 5 });
    expect(events.progress).toHaveBeenLastCalledWith(5);
    first.onboundary?.({ name: 'word', charIndex: 6, charLength: 0 });
    expect(events.progress).toHaveBeenLastCalledWith(6);
    first.onboundary?.({ name: 'sentence', charIndex: 0, charLength: first.text.length });
    first.onboundary?.({ name: 'word', charIndex: 999, charLength: 8 });
    expect(events.progress).toHaveBeenCalledTimes(2);
    first.onend?.();
    expect(events.progress).toHaveBeenLastCalledWith(first.text.length);
    expect(engine.utterance).not.toBe(first);
    engine.utterance.onstart?.();
    engine.utterance.onend?.();
    expect(events.progress).toHaveBeenLastCalledWith(text.length);
    expect(events.end).toHaveBeenCalledTimes(1);
    expect(events.error).not.toHaveBeenCalled();
});

it('pauses, resumes, restarts and ignores retired callbacks after cancellation', async () => {
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!('Hello.', 'C2', events);
    player.start();
    engine.utterance.onstart?.();
    const retired = engine.utterance.onend!;
    player.pause();
    expect(engine.paused).toBe(true);
    player.resume();
    expect(engine.paused).toBe(false);
    player.restart();
    expect(player.started).toBe(false);
    expect(engine.speak).toHaveBeenCalledTimes(2);
    retired();
    expect(events.end).not.toHaveBeenCalled();
    const oldStart = engine.utterance.onstart!;
    player.cancel();
    oldStart();
    expect(events.start).toHaveBeenCalledTimes(1);
    expect(engine.cancel).toHaveBeenCalledTimes(2);
});

it('waits for voice discovery, cleans up listeners and returns null for an unsupported language', async () => {
    vi.useFakeTimers();
    engine.voices = [];
    const pending = prepareBrowserSpeech('ja', new AbortController().signal);
    engine.voices = [{ lang: 'ja-JP', localService: true }] as SpeechSynthesisVoice[];
    engine.dispatchEvent(new Event('voiceschanged'));
    expect(await pending).not.toBeNull();
    expect(vi.getTimerCount()).toBe(0);
    const missing = prepareBrowserSpeech('pt', new AbortController().signal);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await missing).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
});

it('cancels an aborted discovery and bounds the wait for an engine that never starts', async () => {
    vi.useFakeTimers();
    engine.voices = [];
    const controller = new AbortController();
    const missing = prepareBrowserSpeech('ja', controller.signal);
    const rejected = expect(missing).rejects.toMatchObject({ name: 'AbortError' });
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
    engine.voices = [{ lang: 'en-US', localService: true }] as SpeechSynthesisVoice[];
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!('Hello.', 'B1', events);
    player.start();
    await vi.advanceTimersByTimeAsync(10000);
    expect(events.error).toHaveBeenCalledWith('start-timeout', false);
    expect(engine.cancel).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
});

it('distinguishes failures before speech and after speech, and handles blocked autoplay on resume', async () => {
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!('Hello.', 'B1', events);
    player.start();
    engine.utterance.onerror?.({ error: 'not-allowed' });
    expect(events.error).toHaveBeenLastCalledWith('not-allowed', false);
    player.resume();
    engine.utterance.onstart?.();
    engine.utterance.onerror?.({ error: 'interrupted' });
    expect(events.error).toHaveBeenLastCalledWith('interrupted', true);
});
