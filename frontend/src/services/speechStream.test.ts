import { describe, expect, it, vi } from 'vitest';
import { revealedText, speechAlignment } from './reveal';
import { decodedAudio, speechEvents } from './speechStream';

const encoder = new TextEncoder();

describe('incremental speech', () => {
    it('returns fragmented audio and word marks before a terminal event', async () => {
        let source!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({ start: controller => { source = controller; } });
        const release = vi.fn();
        const events = speechEvents({ stream, release });
        const first = events.next();
        source.enqueue(encoder.encode('{"type":"chunk","audio":"YQ==",'));
        source.enqueue(encoder.encode('"timings":[]}\n'));
        const event = (await first).value;
        expect(event.type).toBe('chunk');
        expect([...decodedAudio(event.audio)]).toEqual([97]);
        expect(release).not.toHaveBeenCalled();
        source.enqueue(encoder.encode('{"type":"chunk","audio":"","timings":[{"start":0,"end":0.2,"text":"Olá"}]}\n{"type":"done"}\n'));
        expect((await events.next()).value.timings[0].text).toBe('Olá');
        expect((await events.next()).done).toBe(true);
        expect(release).toHaveBeenCalledOnce();
    });

    it('aborts incomplete audio and releases the request', async () => {
        const release = vi.fn();
        const stream = new ReadableStream<Uint8Array>({ start: controller => {
            controller.enqueue(encoder.encode('{"type":"chunk","audio":"YQ==","timings":[]}\n'));
            controller.close();
        } });
        const events = speechEvents({ stream, release });
        expect((await events.next()).value.type).toBe('chunk');
        await expect(events.next()).rejects.toThrow('incompleto');
        expect(release).toHaveBeenCalledOnce();
    });

    it('keeps the valid spoken prefix through a bad mark or temporary end of the buffer', () => {
        const text = 'Olá, amiga!';
        const alignment = speechAlignment(text);
        alignment.append([{ start: 0.2, end: 0.45, text: 'Olá' }]);
        expect(revealedText(text, 0.15, Infinity, alignment.cues, false)).toBe('');
        expect(revealedText(text, 0.5, 0.4, alignment.cues, false)).toBe('Olá');
        alignment.append([{ start: -1, end: 0.9, text: 'amiga' }]);
        expect(alignment.complete).toBe(false);
        expect(revealedText(text, 0.9, 0.4, alignment.cues, false)).toBe('Olá');
    });
});
