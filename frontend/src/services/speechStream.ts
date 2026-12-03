import type { Speech, SpeechStream } from '../models/types';

const STREAM_MIME = 'audio/mpeg';
export const MAX_REPLAY_BYTES = 8 * 1024 * 1024;
const MAX_STREAM_BYTES = Math.ceil(MAX_REPLAY_BYTES / 3) * 4 + 512_000;

type SpeechEvent =
    | { type: 'chunk'; audio: string; timings: Speech['timings'] }
    | { type: 'timings-invalid' }
    | { type: 'done' };

export function decodedAudio(encoded: string): Uint8Array<ArrayBuffer> {
    const decode = (Uint8Array as typeof Uint8Array & {
        fromBase64?: (value: string) => Uint8Array<ArrayBuffer>;
    }).fromBase64;
    if (decode) return decode(encoded);
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

export async function* speechEvents(delivery: SpeechStream): AsyncGenerator<SpeechEvent> {
    const reader = delivery.stream.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let received = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            received += value.byteLength;
            if (received > MAX_STREAM_BYTES) throw new Error('O áudio ultrapassou o tamanho permitido.');
            pending += decoder.decode(value, { stream: true });
            let newline = pending.indexOf('\n');
            while (newline !== -1) {
                const line = pending.slice(0, newline);
                pending = pending.slice(newline + 1);
                newline = pending.indexOf('\n');
                if (!line.trim()) continue;
                const event = JSON.parse(line);
                if (event?.type === 'error') {
                    throw new Error(event.detail || 'O áudio chegou incompleto. Tente ouvir novamente.');
                }
                if (event?.type === 'done') return;
                if (event?.type === 'timings-invalid') yield { type: 'timings-invalid' };
                if (event?.type === 'chunk') {
                    if (typeof event.audio !== 'string' || !Array.isArray(event.timings)) {
                        throw new Error('O áudio chegou em um formato inválido.');
                    }
                    yield { type: 'chunk', audio: event.audio, timings: event.timings };
                }
            }
        }
        throw new Error('O áudio chegou incompleto. Tente ouvir novamente.');
    } finally {
        delivery.release();
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

function waitForEvent(target: EventTarget, event: string, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const clear = () => {
            clearTimeout(timer);
            target.removeEventListener(event, ready);
            target.removeEventListener('error', failed);
            signal.removeEventListener('abort', failed);
        };
        const ready = () => { clear(); resolve(); };
        const failed = () => { clear(); reject(new Error('A reprodução incremental foi interrompida.')); };
        const timer = setTimeout(failed, 3_000);
        if (signal.aborted) return failed();
        target.addEventListener(event, ready, { once: true });
        target.addEventListener('error', failed, { once: true });
        signal.addEventListener('abort', failed, { once: true });
    });
}

export function progressiveSpeech(signal: AbortSignal) {
    if (typeof MediaSource === 'undefined' || !MediaSource.isTypeSupported(STREAM_MIME)) return null;
    const media = new MediaSource();
    let url = '';
    let player: HTMLAudioElement;
    try {
        url = URL.createObjectURL(media);
        player = new Audio(url);
    } catch {
        if (url) URL.revokeObjectURL(url);
        return null;
    }
    let buffer: SourceBuffer | null = null;
    return {
        player,
        url,
        async append(bytes: Uint8Array<ArrayBuffer>) {
            if (!buffer) {
                if (media.readyState !== 'open') await waitForEvent(media, 'sourceopen', signal);
                buffer = media.addSourceBuffer(STREAM_MIME);
            }
            buffer.appendBuffer(bytes);
            if (buffer.updating) await waitForEvent(buffer, 'updateend', signal);
        },
        finish() {
            if (media.readyState === 'open') media.endOfStream();
        },
    };
}
