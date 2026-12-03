import type { Speech } from '../models/types';

type SpeechCue = { start: number; endIndex: number };

function normalizeSpokenText(text: string): string {
    return text.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function speechAlignment(text: string) {
    // Keep offsets into the displayed text, including any combining marks.
    let normalized = '';
    let end = 0;
    const offsets: number[] = [];
    for (const [original] of text.matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
        const segment = normalizeSpokenText(original);
        end += original.length;
        normalized += segment;
        for (let i = 0; i < segment.length; i++) offsets.push(end);
    }

    const cues: SpeechCue[] = [];
    let cursor = 0;
    let previousStart = 0;
    let invalid = false;
    return {
        cues,
        append(timings: Speech['timings']) {
            if (invalid) return;
            for (const timing of timings) {
                const word = typeof timing?.text === 'string' ? normalizeSpokenText(timing.text) : '';
                if (!word) continue;
                if (!Number.isFinite(timing.start) || !Number.isFinite(timing.end) ||
                        timing.start < previousStart || timing.end < timing.start ||
                        !normalized.startsWith(word, cursor)) {
                    invalid = true;
                    return;
                }
                cursor += word.length;
                cues.push({ start: timing.start, endIndex: offsets[cursor - 1] });
                previousStart = timing.start;
            }
        },
        invalidate() { invalid = true; },
        get complete() { return !invalid && cursor === normalized.length; },
    };
}

export function speechCues(text: string, timings: Speech['timings']): SpeechCue[] {
    if (!timings.length) return [];
    const alignment = speechAlignment(text);
    alignment.append(timings);
    return alignment.complete ? alignment.cues : [];
}

export function revealedText(
    text: string,
    time: number,
    duration: number,
    cues: SpeechCue[],
    complete = true,
): string {
    if (!cues.length) return text;
    if (!Number.isFinite(time)) return '';
    if (complete) {
        if (!Number.isFinite(duration) || duration <= 0) return '';
        if (time >= duration || cues[cues.length - 1].start >= duration) return text;
    }

    let first = 0;
    let last = cues.length;
    while (first < last) {
        const middle = Math.floor((first + last) / 2);
        if (cues[middle].start <= time) first = middle + 1;
        else last = middle;
    }
    return text.slice(0, cues[first - 1]?.endIndex ?? 0);
}
