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

it('shows each complete sentence before speaking it, without word-sized utterances', async () => {
    const text = 'Hello dear friend. Another day.';
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!(text, 'B1', events);
    engine.speak.mockImplementation(utterance => {
        engine.utterance = utterance;
        const displayed = vi.mocked(events.progress).mock.lastCall![0];
        expect(text.slice(0, displayed)).toContain(utterance.text);
    });
    expect(events.progress).not.toHaveBeenCalled();
    player.start();
    const first = engine.utterance;
    expect(first.text).toBe('Hello dear friend. ');
    expect(events.progress).toHaveBeenLastCalledWith(first.text.length);
    expect(player.started).toBe(false);
    first.onstart?.();
    expect(player.started).toBe(true);
    first.onboundary?.({ name: 'word', charIndex: 6, charLength: 0 });
    expect(events.progress).toHaveBeenCalledTimes(1);
    first.onend?.();
    expect(engine.utterance.text).toBe('Another day.');
    expect(events.progress).toHaveBeenLastCalledWith(text.length);
    expect(events.end).not.toHaveBeenCalled();
    engine.utterance.onstart?.();
    engine.utterance.onend?.();
    expect(engine.speak).toHaveBeenCalledTimes(2);
    expect(events.end).toHaveBeenCalledTimes(1);
    expect(events.error).not.toHaveBeenCalled();
});

it.each(Object.keys(browserLocales) as Language[])('shows sentences first in %s even without boundary events, without repeating or losing text', async language => {
    const text = language === 'ja' ? 'こんにちは。今日は良い天気ですね。' : 'Hello, dear friend! Another day.';
    const factory = await prepareBrowserSpeech(language, new AbortController().signal);
    const player = factory!(text, 'A2', events);
    engine.speak.mockImplementation(utterance => {
        engine.utterance = utterance;
        expect(text.slice(0, vi.mocked(events.progress).mock.lastCall![0])).toContain(utterance.text);
    });
    player.start();
    expect(events.progress).toHaveBeenCalledTimes(1);
    let delivered = '', count = 0;
    while (!vi.mocked(events.end).mock.calls.length && count++ < 50) {
        const utterance = engine.utterance;
        utterance.onstart?.();
        expect(utterance.rate).toBe(.9);
        delivered += utterance.text;
        utterance.onend?.();
    }
    expect(count).toBeLessThan(50);
    expect(delivered).toBe(text);
    expect(events.end).toHaveBeenCalledTimes(1);
    expect(events.error).not.toHaveBeenCalled();
});

it('keeps entire sentences continuous on later replies too', async () => {
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const first = factory!('Hello friend.', 'B1', events);
    first.start(); engine.utterance.onstart?.();
    engine.utterance.onend?.();
    const second = factory!('Another friendly day.', 'B1', events);
    second.start();
    expect(engine.utterance.text).toBe('Another friendly day.');
    engine.utterance.onstart?.();
    expect(events.progress).toHaveBeenLastCalledWith('Another friendly day.'.length);
    engine.utterance.onboundary?.({ name: 'word', charIndex: 8, charLength: 0 });
    expect(events.progress).toHaveBeenLastCalledWith('Another friendly day.'.length);
    second.cancel();
});

it('does not show or start the next sentence when an end event races with pause', async () => {
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!('Hello friend. Another day.', 'B1', events);
    player.start(); engine.utterance.onstart?.();
    player.pause();
    engine.utterance.onend?.();
    expect(engine.speak).toHaveBeenCalledTimes(1);
    expect(events.progress).toHaveBeenLastCalledWith('Hello friend. '.length);
    player.resume();
    expect(engine.speak).toHaveBeenCalledTimes(2);
    expect(engine.utterance.text).toBe('Another day.');
    expect(events.progress).toHaveBeenLastCalledWith('Hello friend. Another day.'.length);
    engine.utterance.onstart?.();
    expect(events.progress).toHaveBeenLastCalledWith('Hello friend. Another day.'.length);
    player.cancel();
});

it('can pause voice startup without a false timeout, then restores its timeout on resume', async () => {
    vi.useFakeTimers();
    const factory = await prepareBrowserSpeech('en', new AbortController().signal);
    const player = factory!('Hello friend.', 'B1', events);
    player.start(); player.pause();
    await vi.advanceTimersByTimeAsync(15000);
    expect(events.progress).toHaveBeenLastCalledWith('Hello friend.'.length);
    expect(events.error).not.toHaveBeenCalled();
    player.resume();
    await vi.advanceTimersByTimeAsync(10000);
    expect(events.error).toHaveBeenCalledWith('start-timeout', false);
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
