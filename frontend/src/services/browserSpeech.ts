import type { Language, Level } from '../models/types';

export const browserLocales: Record<Language, string> = {
    en: 'en-US', es: 'es-ES', fr: 'fr-FR', de: 'de-DE', it: 'it-IT', pt: 'pt-BR', ja: 'ja-JP',
};

export interface BrowserSpeechEvents {
    start: () => void;
    progress: (endIndex: number) => void;
    end: () => void;
    error: (code: string, started: boolean) => void;
}

export interface BrowserSpeech {
    readonly started: boolean;
    start: () => void;
    pause: () => void;
    resume: () => void;
    restart: () => void;
    cancel: () => void;
}

export type BrowserSpeechFactory = (text: string, level: Level, events: BrowserSpeechEvents) => BrowserSpeech;

function selectVoice(engine: SpeechSynthesis, language: Language, gender?: 'male' | 'female') {
    const locale = browserLocales[language].toLowerCase();
    const voices = engine.getVoices().filter(voice => voice.lang.replaceAll('_', '-').toLowerCase().split('-')[0] === language);
    // The Web Speech API has no gender field. Prefer recognizable device voice
    // names when available, without guessing the gender of unknown voices.
    const feminine = /\b(female|zira|jenny|aria|samantha|victoria|helena|hortense|paulina|alice|kyoko|nanami|francisca)\b/i;
    const masculine = /\b(male|david|guy|daniel|jorge|pablo|thomas|cosimo|ichiro|antonio)\b/i;
    const score = (voice: SpeechSynthesisVoice) =>
        Number(voice.lang.replaceAll('_', '-').toLowerCase() === locale) * 8 +
        Number(voice.localService) * 4 + Number(gender === 'female' ? feminine.test(voice.name) : gender === 'male' && masculine.test(voice.name)) * 2 + Number(voice.default);
    return voices.sort((a, b) => score(b) - score(a))[0] ?? null;
}

async function compatibleVoice(engine: SpeechSynthesis, language: Language, signal: AbortSignal, gender?: 'male' | 'female') {
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const available = selectVoice(engine, language, gender);
    if (available) return available;
    // Some browsers populate their voice list asynchronously on the first use.
    return new Promise<SpeechSynthesisVoice | null>((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            engine.removeEventListener('voiceschanged', changed);
            signal.removeEventListener('abort', aborted);
        };
        const changed = () => {
            const voice = selectVoice(engine, language, gender);
            if (voice) { cleanup(); resolve(voice); }
        };
        const aborted = () => { cleanup(); reject(new DOMException('Aborted', 'AbortError')); };
        const timer = setTimeout(() => { cleanup(); resolve(selectVoice(engine, language, gender)); }, 1000);
        engine.addEventListener('voiceschanged', changed);
        signal.addEventListener('abort', aborted, { once: true });
        changed();
    });
}

function sentences(text: string, language: Language) {
    if (typeof Intl.Segmenter === 'function') {
        return [...new Intl.Segmenter(language, { granularity: 'sentence' }).segment(text)]
            .map(value => ({ text: value.segment, offset: value.index }));
    }
    return [...text.matchAll(/[^.!?。！？]+[.!?。！？]*\s*|[.!?。！？]+\s*/gu)]
        .map(value => ({ text: value[0], offset: value.index }));
}

function words(text: string, language: Language) {
    if (typeof Intl.Segmenter === 'function') {
        return [...new Intl.Segmenter(language, { granularity: 'word' }).segment(text)]
            .filter(value => value.isWordLike)
            .map(value => ({ start: value.index, end: value.index + value.segment.length }));
    }
    return [...text.matchAll(/[\p{L}\p{N}\p{M}]+(?:['’][\p{L}\p{N}\p{M}]+)*/gu)]
        .map(value => ({ start: value.index, end: value.index + value[0].length }));
}

function player(engine: SpeechSynthesis, voice: SpeechSynthesisVoice, language: Language,
    text: string, level: Level, events: BrowserSpeechEvents,
    support: { wordBoundaries: boolean | null }): BrowserSpeech {
    const parts = sentences(text, language).filter(part => part.text.trim())
        .map(part => ({ ...part, words: words(part.text, language) }));
    let current: SpeechSynthesisUtterance | null = null;
    let generation = 0;
    let index = 0;
    let cursor = 0;
    let spoken = false;
    let stopped = false;
    let paused = false;
    let progress = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let resumed = () => {};

    function clear() {
        clearTimeout(timer);
        resumed = () => {};
        if (current) {
            current.onstart = current.onboundary = current.onend = current.onerror = null;
            current = null;
        }
    }
    function cancel() {
        stopped = true;
        generation++;
        const owned = current !== null;
        clear();
        if (owned) engine.cancel();
    }
    function reveal(end: number) {
        if (end > progress && end <= text.length) {
            progress = end;
            events.progress(end);
        }
    }
    function speak() {
        if (stopped || paused) return;
        if (index >= parts.length) { events.end(); return; }
        const part = parts[index];
        const remaining = part.words.filter(word => word.end > cursor);
        // Learn capabilities from the first real spoken word, without a silent
        // probe, guessed timestamps or repeating any of the user's answer.
        // Engines without word events use actual utterance starts per word.
        const end = support.wordBoundaries === true ? part.text.length : remaining[1]?.start ?? part.text.length;
        const offset = part.offset + cursor;
        const chunk = part.text.slice(cursor, end);
        const chunkWords = remaining.filter(word => word.start < end)
            .map(word => ({ start: word.start - cursor, end: word.end - cursor }));
        const revision = generation;
        const utterance = new SpeechSynthesisUtterance(chunk);
        let began = false;
        let announced = false;
        let boundarySeen = false;
        current = utterance;
        utterance.voice = voice;
        utterance.lang = browserLocales[language];
        utterance.rate = level === 'A1' ? .82 : level === 'A2' ? .9 : 1;
        const active = () => !stopped && generation === revision && current === utterance;
        const announce = () => {
            if (paused || announced) return;
            announced = true;
            events.start();
            if (chunkWords.length) reveal(offset + chunkWords[0].end);
        };
        utterance.onstart = () => {
            if (!active()) return;
            clearTimeout(timer);
            began = true;
            spoken = true;
            announce();
        };
        utterance.onboundary = event => {
            if (!active() || !began || paused || event.name !== 'word') return;
            const start = event.charIndex;
            if (!Number.isInteger(start) || start < 0 || start >= chunk.length) return;
            const word = chunkWords.find(value => value.end > start);
            if (!word) return;
            boundarySeen = true;
            support.wordBoundaries = true;
            // charLength can be zero or describe more than the current word.
            // Derive its end from the original text at the real event position.
            reveal(offset + word.end);
        };
        utterance.onend = () => {
            if (!active()) return;
            support.wordBoundaries = boundarySeen;
            reveal(offset + chunk.length);
            clear();
            cursor = end;
            if (cursor >= part.text.length) { index++; cursor = 0; }
            speak();
        };
        utterance.onerror = event => {
            if (!active()) return;
            clear();
            events.error(event.error, spoken);
        };
        const watchStart = () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
                if (!active()) return;
                cancel();
                events.error('start-timeout', spoken);
            }, 10000);
        };
        resumed = () => { if (began) announce(); else watchStart(); };
        watchStart();
        try {
            if (engine.paused) engine.resume();
            engine.speak(utterance);
        } catch {
            clear();
            events.error('synthesis-failed', spoken);
        }
    }
    return {
        get started() { return spoken; },
        start: speak,
        pause: () => {
            paused = true;
            clearTimeout(timer);
            try { engine.pause(); }
            catch { events.error('synthesis-failed', spoken); }
        },
        resume: () => {
            paused = false;
            try {
                if (current) { engine.resume(); resumed(); }
                else { stopped = false; speak(); }
            } catch { events.error('synthesis-failed', spoken); }
        },
        restart: () => {
            cancel();
            stopped = false;
            paused = false;
            spoken = false;
            index = cursor = progress = 0;
            speak();
        },
        cancel,
    };
}

export async function prepareBrowserSpeech(language: Language, signal: AbortSignal, gender?: 'male' | 'female'): Promise<BrowserSpeechFactory | null> {
    if (typeof speechSynthesis === 'undefined' || typeof SpeechSynthesisUtterance !== 'function') return null;
    const engine = speechSynthesis;
    let voice: SpeechSynthesisVoice | null;
    try { voice = await compatibleVoice(engine, language, signal, gender); }
    catch (error) {
        if (signal.aborted) throw error;
        return null;
    }
    const support = { wordBoundaries: null as boolean | null };
    return voice ? (text, level, events) => player(engine, voice, language, text, level, events, support) : null;
}
