// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useConversationViewModel } from './useConversationViewModel';
import { api, ApiError } from '../services/api';
import { defaultCharacter } from '../models/catalog';
import type { Conversation } from '../models/types';
import { prepareBrowserSpeech, type BrowserSpeechEvents } from '../services/browserSpeech';
import * as outbox from '../services/conversationOutbox';

vi.mock('../services/browserSpeech', () => ({ prepareBrowserSpeech: vi.fn() }));

vi.mock('../services/api', async (importOriginal) => ({
    api: { transcribe: vi.fn(), turn: vi.fn(), speech: vi.fn(), authorizeBrowserSpeech: vi.fn(), conversation: vi.fn() },
    ApiError: (await importOriginal<typeof import('../services/api')>()).ApiError,
}));

const conversation: Conversation = {
    id: 'local-test',
    title: 'Test',
    character_id: 'friend',
    snapshot: defaultCharacter,
    language: 'en',
    level: 'B1',
    scene: 'park',
    messages: [],
    version: 0,
    created_at: '2026-11-05T00:00:00Z',
    updated_at: '2026-11-05T00:00:00Z',
};

class Recorder {
    static instances: Recorder[] = [];
    static isTypeSupported() {
        return true;
    }
    state = 'inactive';
    mimeType = 'audio/webm';
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    data = 'actual-test-recording';
    constructor() {
        Recorder.instances.push(this);
    }
    start() {
        this.state = 'recording';
    }
    pause() {
        this.state = 'paused';
    }
    resume() {
        this.state = 'recording';
    }
    stop() {
        this.state = 'inactive';
        this.ondataavailable?.({
            data: new Blob([this.data], { type: 'audio/webm' }),
        });
        this.onstop?.();
    }
}

let root: Root;
let vm: ReturnType<typeof useConversationViewModel>;
let stopTrack: ReturnType<typeof vi.fn>;
let capture: ReturnType<typeof vi.fn>;
let updateConversation: ReturnType<typeof vi.fn>;
let activeConversation: Conversation;

function Harness() {
    vm = useConversationViewModel(activeConversation, updateConversation);
    return null;
}

beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.clearAllMocks();
    vi.mocked(prepareBrowserSpeech).mockResolvedValue(null);
    vi.stubGlobal('speechSynthesis', new EventTarget());
    activeConversation = conversation;
    Recorder.instances = [];
    stopTrack = vi.fn();
    capture = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
    updateConversation = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: capture },
    });
    vi.stubGlobal('MediaRecorder', Recorder);
    vi.mocked(api.transcribe).mockResolvedValue({ text: 'I enjoy music.' });
    vi.mocked(api.turn).mockResolvedValue({
        ...conversation,
        version: 1,
        messages: [
            {
                id: 'user-message',
                role: 'user',
                content: 'I enjoy music.',
                revision: 0,
                created_at: '',
            },
            {
                id: 'ai-message',
                role: 'assistant',
                content: 'Which music do you like?',
                revision: 0,
                created_at: '',
            },
        ],
    });
    // Speech is unavailable in this test; text must still be saved once.
    vi.mocked(api.speech).mockRejectedValue(new Error('Voice unavailable'));
    root = createRoot(document.createElement('div'));
    await act(async () => {
        root.render(<Harness />);
    });
});

describe('native browser voice', () => {
    const message = { id: 'native-reply', role: 'assistant' as const, content: 'Hello friend.', revision: 0, created_at: '' };

    function native() {
        let events!: BrowserSpeechEvents;
        let began = false;
        const player = {
            get started() { return began; },
            start: vi.fn(), pause: vi.fn(), resume: vi.fn(),
            restart: vi.fn(() => { began = false; }), cancel: vi.fn(),
        };
        vi.mocked(prepareBrowserSpeech).mockResolvedValue((_text, _level, callbacks) => {
            events = callbacks;
            return player;
        });
        speechSynthesis.dispatchEvent(new Event('voiceschanged'));
        vi.mocked(api.authorizeBrowserSpeech).mockResolvedValue({ text: message.content,
            revision: 0, language: 'en', level: 'B1' });
        return { player, get events() { return events; }, started: () => { began = true; events.start(); } };
    }

    it('commits the sentence to the interface before the native engine starts its audio', async () => {
        const voice = native();
        const fullText = 'Hello friend. Another day.';
        vi.mocked(api.authorizeBrowserSpeech).mockResolvedValue({ text: fullText, revision: 0, language: 'en', level: 'B1' });
        voice.player.start.mockImplementation(() => {
            voice.events.progress('Hello friend. '.length);
            expect(vm.displayText).toBe('Hello friend. ');
            expect(vm.displayText).not.toContain('Another');
            voice.started();
        });
        await act(async () => { await vm.play({ ...message, content: fullText }); });
        expect(vm.state).toBe('playing');
        expect(api.speech).not.toHaveBeenCalled();
    });

    it('uses native speech first, keeps text hidden until speech and never asks Speechify to synthesize', async () => {
        const voice = native();
        await act(async () => { await vm.play(message); });
        expect(api.authorizeBrowserSpeech).toHaveBeenCalledTimes(1);
        expect(api.authorizeBrowserSpeech).toHaveBeenCalledWith('local-test', message.id, 0, expect.any(Object));
        expect(api.speech).not.toHaveBeenCalled();
        expect(vm.state).toBe('voicing');
        expect(vm.displayText).toBe('');
        await act(async () => { voice.started(); voice.events.progress(5); });
        expect(vm.state).toBe('playing');
        expect(vm.displayText).toBe('Hello');
        await act(async () => { vm.pauseAudio(); });
        expect(vm.state).toBe('paused');
        expect(voice.player.pause).toHaveBeenCalledTimes(1);
        await act(async () => { await vm.continueAudio(); });
        expect(vm.state).toBe('playing');
        expect(voice.player.resume).toHaveBeenCalledTimes(1);
        await act(async () => { await vm.restartAudio(); });
        expect(vm.displayText).toBe('');
        expect(vm.progress).toBe(0);
        expect(voice.player.restart).toHaveBeenCalledTimes(1);
        await act(async () => { voice.started(); voice.events.end(); });
        expect(vm.displayText).toBe(message.content);
        expect(vm.state).toBe('idle');
        await act(async () => { await vm.play(message); });
        expect(api.authorizeBrowserSpeech).toHaveBeenCalledTimes(1);
        expect(api.speech).not.toHaveBeenCalled();
    });

    it('keeps a newly generated reply hidden until native playback reveals it', async () => {
        const voice = native();
        vi.mocked(api.authorizeBrowserSpeech).mockResolvedValue({ text: 'Which music do you like?',
            revision: 0, language: 'en', level: 'B1' });
        await act(async () => { await vm.send('message', 'I enjoy music.'); });
        expect(updateConversation).toHaveBeenCalledTimes(1);
        expect(vm.pendingReplyId).toBe('ai-message');
        expect(vm.displayText).toBe('');
        await act(async () => { voice.started(); voice.events.progress(5); });
        expect(vm.displayText).toBe('Which');
        expect(vm.displayText).not.toContain('music');
        await act(async () => { voice.events.end(); });
        expect(vm.displayText).toBe('Which music do you like?');
        expect(vm.pendingReplyId).toBeNull();
        expect(api.speech).not.toHaveBeenCalled();
    });

    it('does not read content rejected by the backend or bypass its approval with Speechify', async () => {
        const voice = native();
        vi.mocked(api.authorizeBrowserSpeech).mockRejectedValue(new ApiError('Not allowed.', 422));
        await act(async () => { await vm.play(message); });
        expect(vm.state).toBe('error');
        expect(vm.error).toBe('Not allowed.');
        expect(voice.player.start).not.toHaveBeenCalled();
        expect(api.speech).not.toHaveBeenCalled();
    });

    it('falls back once when native speech fails before starting and preserves the saved text', async () => {
        const voice = native();
        const preparations = vi.mocked(prepareBrowserSpeech).mock.calls.length;
        await act(async () => { await vm.play(message); });
        await act(async () => { voice.events.error('synthesis-unavailable', false); });
        expect(voice.player.cancel).toHaveBeenCalledTimes(1);
        expect(prepareBrowserSpeech).toHaveBeenCalledTimes(preparations);
        expect(api.speech).toHaveBeenCalledTimes(1);
        expect(vm.state).toBe('error');
        expect(vm.displayText).toBe(message.content);
    });

    it('does not duplicate partially spoken audio when the native engine fails', async () => {
        const voice = native();
        await act(async () => { await vm.play(message); });
        await act(async () => { voice.started(); voice.events.progress(5); voice.events.error('interrupted', true); });
        expect(vm.state).toBe('error');
        expect(vm.displayText).toBe(message.content);
        expect(api.speech).not.toHaveBeenCalled();
        await act(async () => { voice.events.end(); });
        expect(vm.state).toBe('error');
    });

    it('offers continuation after blocked autoplay without generating a second audio', async () => {
        const voice = native();
        await act(async () => { await vm.play(message); });
        await act(async () => { voice.events.error('not-allowed', false); });
        expect(vm.state).toBe('paused');
        expect(vm.error).toContain('Continuar');
        await act(async () => { await vm.continueAudio(); voice.started(); });
        expect(vm.state).toBe('playing');
        expect(vm.error).toBe('');
        expect(api.speech).not.toHaveBeenCalled();
    });

    it('rejects a stale approval and reauthorizes a new message revision', async () => {
        const voice = native();
        const revised = { ...message, revision: 1 };
        await act(async () => { await vm.play(revised); });
        expect(voice.player.start).not.toHaveBeenCalled();
        expect(vm.error).toContain('resposta mudou');
        vi.mocked(api.authorizeBrowserSpeech).mockResolvedValue({ text: message.content,
            revision: 1, language: 'en', level: 'B1' });
        await act(async () => { await vm.play(revised); });
        expect(voice.player.start).toHaveBeenCalledTimes(1);
        expect(api.authorizeBrowserSpeech).toHaveBeenCalledTimes(2);
        expect(api.speech).not.toHaveBeenCalled();
    });

    it('cancels native speech before recording and ignores its late events', async () => {
        const voice = native();
        await act(async () => { await vm.play(message); voice.started(); voice.events.progress(5); });
        await act(async () => { await vm.restartRecording(); });
        expect(voice.player.cancel).toHaveBeenCalledTimes(1);
        expect(vm.state).toBe('recording');
        const text = vm.displayText;
        await act(async () => { voice.events.progress(message.content.length); voice.events.end(); });
        expect(vm.state).toBe('recording');
        expect(vm.displayText).toBe(text);
    });
});

afterEach(async () => {
    if (root) await act(async () => root.unmount());
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
});

describe('journal-first conversations', () => {
    it('does not call Speechify while an old archive is preparing its memory', async () => {
        activeConversation = { ...conversation, native_voice_only: true };
        await act(async () => { root.render(<Harness />); });
        await act(async () => { await vm.play({ id: 'archive', role: 'assistant', content: 'Hello friend.', revision: 0, created_at: '' }); });
        expect(api.speech).not.toHaveBeenCalled();
        expect(vm.displayText).toBe('Hello friend.');
    });

    async function setup() {
        activeConversation = { ...conversation, async_conversation: true, owner_id: 'owner', persisted_version: 0 };
        vi.mocked(api.conversation).mockResolvedValue(activeConversation);
        vi.spyOn(outbox, 'pendingTurns').mockResolvedValue([]);
        vi.spyOn(outbox, 'putTurn').mockResolvedValue();
        vi.spyOn(outbox, 'acknowledgeTurns').mockResolvedValue();
        vi.spyOn(outbox, 'watchConversation').mockReturnValue(() => {});
        const result = { ...activeConversation, version: 1, messages: [{ id: 'new-reply', role: 'assistant' as const,
            content: 'Hello friend.', revision: 0, created_at: '', native_speech: true }] };
        vi.spyOn(outbox, 'deliverTurn').mockResolvedValue(result);
        await act(async () => { root.render(<Harness />); });
        return result;
    }

    it('identifies recovery GET triggers without changing their frequency', async () => {
        await setup();
        vi.mocked(api.conversation).mockClear();
        const notify = vi.mocked(outbox.watchConversation).mock.calls[0][0];
        await act(async () => { window.dispatchEvent(new Event('focus')); });
        await act(async () => { notify('owner', conversation.id, 'local'); });
        await act(async () => { notify('owner', conversation.id, 'broadcast'); });
        expect(vi.mocked(api.conversation).mock.calls.map(([, options]) => options?.diagnosticReason))
            .toEqual(['focus', 'outbox', 'other-tab']);
        expect(outbox.deliverTurn).not.toHaveBeenCalled();
    });

    it('updates immediately and speaks an approved reply without an authorization or TTS round trip', async () => {
        await setup();
        let events!: BrowserSpeechEvents;
        const player = { started: false, start: vi.fn(), pause: vi.fn(), resume: vi.fn(), restart: vi.fn(), cancel: vi.fn() };
        vi.mocked(prepareBrowserSpeech).mockResolvedValue((_text, _level, callbacks) => { events = callbacks; return player; });
        speechSynthesis.dispatchEvent(new Event('voiceschanged'));
        await act(async () => { await vm.send('message', 'Hello'); });
        expect(outbox.putTurn).toHaveBeenCalledTimes(1);
        expect(outbox.deliverTurn).toHaveBeenCalledTimes(1);
        expect(updateConversation).toHaveBeenCalledTimes(1);
        expect(vm.pendingReplyId).toBe('new-reply');
        expect(vm.displayText).toBe('');
        expect(api.authorizeBrowserSpeech).not.toHaveBeenCalled();
        expect(api.speech).not.toHaveBeenCalled();
        await act(async () => { events.start(); events.progress(5); });
        expect(vm.displayText).toBe('Hello');
        expect(vm.syncStatus).toContain('Sincronizando');
    });

    it('sends a recording in the turn itself, without a separate transcription request', async () => {
        await setup();
        await act(async () => { await vm.microphone(); });
        await act(async () => { await vm.microphone(); });
        await act(async () => { await vm.sendRecording(); });
        expect(outbox.deliverTurn).toHaveBeenCalledTimes(1);
        expect(vi.mocked(outbox.deliverTurn).mock.calls[0][0].audio).toBeInstanceOf(Blob);
        expect(api.transcribe).not.toHaveBeenCalled();
        expect(api.speech).not.toHaveBeenCalled();
        expect(updateConversation).toHaveBeenCalledTimes(1);
        expect(vm.displayText).toBe('Hello friend.');
    });

    it('retains a failed delivery and retries the same operation identifier', async () => {
        await setup();
        vi.mocked(outbox.deliverTurn).mockRejectedValueOnce(new ApiError('Provider unavailable', 503));
        await act(async () => { await vm.send('message', 'Keep my message'); });
        const id = vi.mocked(outbox.deliverTurn).mock.calls[0][0].id;
        expect(updateConversation).not.toHaveBeenCalled();
        expect(vm.state).toBe('error');
        await act(async () => { await vm.retry(); });
        expect(vi.mocked(outbox.deliverTurn).mock.calls[1][0].id).toBe(id);
        expect(updateConversation).toHaveBeenCalledTimes(1);
        expect(api.speech).not.toHaveBeenCalled();
    });
});

describe('conversation playback and recording drafts', () => {
    it('pauses and resumes at the same time, and restarts cached audio and text from zero', async () => {
        vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
        class Player {
            static latest: Player;
            currentTime = 0;
            duration = 3;
            src = '';
            paused = true;
            ontimeupdate: (() => void) | null = null;
            onseeked: (() => void) | null = null;
            onended: (() => void) | null = null;
            onerror: (() => void) | null = null;
            constructor() {
                Player.latest = this;
            }
            pause() {
                this.paused = true;
            }
            async play() {
                this.paused = false;
            }
        }
        vi.stubGlobal('Audio', Player);
        vi.mocked(api.speech).mockResolvedValue({
            audio: btoa('test-audio'),
            mime: 'audio/wav',
            provider: 'gemini',
            voice: 'test',
            timings: [
                { start: 0.1, end: 0.8, text: 'Hello' },
                { start: 1, end: 1.8, text: 'friend' },
                { start: 2, end: 2.8, text: 'again' },
            ],
        });
        await act(async () => {
            await vm.play({
                id: 'reply',
                role: 'assistant',
                content: 'Hello friend again.',
                revision: 0,
                created_at: '',
            });
        });
        const player = Player.latest;
        await act(async () => {
            player.currentTime = 1.4;
            vi.advanceTimersToNextFrame();
        });
        expect(vm.displayText).toBe('Hello friend');
        expect(vm.progress).toBeCloseTo(1.4 / 3);
        await act(async () => {
            vm.pauseAudio();
        });
        expect(vm.state).toBe('paused');
        expect(vm.displayText).toBe('Hello friend');
        expect(player.paused).toBe(true);
        const pausedText = vm.displayText;
        await act(async () => {
            vi.advanceTimersByTime(500);
        });
        expect(vm.displayText).toBe(pausedText);
        await act(async () => {
            player.currentTime = 0.4;
            player.onseeked?.();
        });
        expect(vm.displayText).toBe('Hello');
        await act(async () => {
            await vm.continueAudio();
        });
        expect(player.currentTime).toBe(0.4);
        expect(vm.state).toBe('playing');
        await act(async () => {
            vm.pauseAudio();
        });
        await act(async () => {
            await vm.restartAudio();
        });
        expect(player.currentTime).toBe(0);
        expect(vm.progress).toBe(0);
        expect(vm.displayText).not.toContain('friend');
        expect(vm.state).toBe('playing');
        await act(async () => {
            player.currentTime = 3;
            player.onended?.();
        });
        expect(vm.displayText).toBe('Hello friend again.');
        await act(async () => {
            await vm.restartAudio();
        });
        expect(player.currentTime).toBe(0);
        expect(api.speech).toHaveBeenCalledTimes(1);
    });
    it('waits for a new user message after a refusal instead of generating an alternative', async () => {
        activeConversation = { ...conversation, awaiting_user: true };
        await act(async () => {
            root.render(<Harness />);
        });
        await act(async () => {
            await vm.send('topic');
            await vm.send('regenerate');
            await vm.send('start');
        });
        expect(api.turn).not.toHaveBeenCalled();
        await act(async () => {
            await vm.send('message', 'Can we talk about music?');
        });
        expect(api.turn).toHaveBeenCalledTimes(1);
        expect(api.turn).toHaveBeenCalledWith(
            'local-test',
            'message',
            'Can we talk about music?',
            0,
            expect.any(String),
            expect.objectContaining({ signal: expect.any(AbortSignal), interaction: expect.any(String) }),
        );
    });
    it('shows the selected replay text and ignores a retired player error on a new turn', async () => {
        class Player {
            static latest: Player;
            onended: (() => void) | null = null;
            ontimeupdate: (() => void) | null = null;
            onerror: (() => void) | null = null;
            currentTime = 0;
            duration = 10;
            constructor() {
                Player.latest = this;
            }
            set src(value: string) {
                if (!value) queueMicrotask(() => this.onerror?.());
            }
            async play() {}
            pause() {}
        }
        vi.stubGlobal('Audio', Player);
        vi.mocked(api.speech).mockResolvedValue({
            audio: btoa('test-audio'),
            mime: 'audio/mpeg',
            timings: [],
            provider: 'test',
            voice: 'test',
        });
        await act(async () => {
            await vm.play({
                id: 'old-message',
                role: 'assistant',
                content: 'Hello.',
                revision: 0,
                created_at: '',
            });
        });
        expect(vm.state).toBe('playing');
        expect(vm.displayText).toBe('');
        await act(async () => {
            Player.latest.currentTime = 10;
            Player.latest.onended?.();
        });
        expect(vm.displayText).toBe('Hello.');
        let finish!: (result: Conversation) => void;
        vi.mocked(api.turn).mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = resolve;
                }),
        );
        await act(async () => {
            void vm.send('message', 'Next question.');
            await Promise.resolve();
        });
        expect(vm.state).toBe('thinking');
        expect(vm.error).toBe('');
        await act(async () => {
            finish({ ...conversation, version: 1 });
        });
    });

    it('finishes locally and sends the captured blob only after an explicit send', async () => {
        await act(async () => {
            await vm.microphone();
        });
        expect(vm.state).toBe('recording');
        expect(api.transcribe).not.toHaveBeenCalled();
        expect(Recorder.instances[0].state).toBe('recording');
        await act(async () => {
            await vm.microphone();
        });
        expect(vm.state).toBe('recording-ready');
        expect(vm.recording.url).not.toBe('');
        expect(api.transcribe).not.toHaveBeenCalled();
        expect(api.turn).not.toHaveBeenCalled();
        await act(async () => {
            await vm.sendRecording();
        });
        expect(api.transcribe).toHaveBeenCalledTimes(1);
        const blob = vi.mocked(api.transcribe).mock.calls[0][1];
        expect(await blob.text()).toBe('actual-test-recording');
        expect(api.turn).toHaveBeenCalledTimes(1);
        expect(api.turn).toHaveBeenCalledWith(
            'local-test',
            'message',
            'I enjoy music.',
            0,
            expect.any(String),
            expect.objectContaining({ signal: expect.any(AbortSignal), interaction: expect.any(String) }),
        );
        expect(stopTrack).toHaveBeenCalledTimes(1);
    });

    it('shows permission refusal without inventing a transcription or sending a turn', async () => {
        capture.mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
        await act(async () => {
            await vm.microphone();
        });
        expect(vm.state).toBe('error');
        expect(vm.error).toContain('Permita o microfone');
        expect(api.transcribe).not.toHaveBeenCalled();
        expect(api.turn).not.toHaveBeenCalled();
    });

    it('stops capture and discards an unfinished recording when leaving the conversation', async () => {
        await act(async () => {
            await vm.microphone();
        });
        await act(async () => root.unmount());
        expect(stopTrack).toHaveBeenCalledTimes(1);
        expect(Recorder.instances[0].state).toBe('inactive');
        expect(api.transcribe).not.toHaveBeenCalled();
    });

    it('retains the recording for retry after transcription failure, with no fictional message', async () => {
        vi.mocked(api.transcribe).mockRejectedValueOnce(new ApiError('Formato de áudio não suportado.', 415));
        await act(async () => {
            await vm.microphone();
        });
        await act(async () => {
            await vm.microphone();
        });
        await act(async () => {
            await vm.sendRecording();
        });
        expect(vm.state).toBe('recording-ready');
        expect(vm.retryKind).toBe('upload');
        expect(vm.error).toBe('Formato de áudio não suportado.');
        expect(api.turn).not.toHaveBeenCalled();
        const original = vi.mocked(api.transcribe).mock.calls[0][1];
        await act(async () => {
            await vm.retry();
        });
        expect(api.transcribe).toHaveBeenCalledTimes(2);
        expect(vi.mocked(api.transcribe).mock.calls[1][1]).toBe(original);
        expect(api.turn).toHaveBeenCalledTimes(1);
    });

    it('keeps loading through recoverable errors and confirms the same recorded turn once', async () => {
        vi.useFakeTimers();
        class Player {
            static latest: Player;
            currentTime = 0;
            duration = 4;
            ontimeupdate: (() => void) | null = null;
            onloadedmetadata: (() => void) | null = null;
            constructor() { Player.latest = this; }
            play = vi.fn(() => new Promise<void>((resolve) => { beginPlayback = resolve; }));
            pause() {}
        }
        let beginPlayback!: () => void;
        vi.stubGlobal('Audio', Player);
        vi.mocked(api.transcribe).mockRejectedValueOnce(new ApiError('Connection lost', 0, true));
        vi.mocked(api.turn)
            .mockRejectedValueOnce(new ApiError('Interrupted body', 200, true))
            .mockRejectedValueOnce(new ApiError('Processing', 409, false, 2));
        vi.mocked(api.speech)
            .mockRejectedValueOnce(new ApiError('Gateway', 504, true))
            .mockResolvedValue({
                audio: btoa('test-audio'), mime: 'audio/mpeg', provider: 'speechify', voice: 'test',
                timings: [
                    { start: 0, end: 0.2, text: 'Which' },
                    { start: 0.7, end: 0.95, text: 'music' },
                    { start: 1.2, end: 1.4, text: 'do' },
                    { start: 1.5, end: 1.8, text: 'you' },
                    { start: 2.1, end: 2.6, text: 'like' },
                ],
            });
        await act(async () => { await vm.microphone(); });
        await act(async () => { await vm.microphone(); });
        await act(async () => { void vm.sendRecording(); });
        expect(vm.state).toBe('uploading');
        expect(vm.error).toBe('');
        expect(api.turn).not.toHaveBeenCalled();

        await act(async () => { await vi.advanceTimersByTimeAsync(750); });
        expect(vm.state).toBe('thinking');
        expect(vm.error).toBe('');
        expect(api.transcribe).toHaveBeenCalledTimes(2);
        expect(vi.mocked(api.transcribe).mock.calls[0][1]).toBe(vi.mocked(api.transcribe).mock.calls[1][1]);
        await act(async () => { await vi.advanceTimersByTimeAsync(750); });
        expect(vm.state).toBe('thinking');
        expect(vm.error).toBe('');
        expect(api.turn).toHaveBeenCalledTimes(2);

        await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
        expect(vm.state).toBe('voicing');
        expect(vm.displayText).toBe('');
        expect(vm.error).toBe('');
        const calls = vi.mocked(api.turn).mock.calls;
        expect(calls).toHaveLength(3);
        expect(calls[1]).toEqual(calls[0]);
        expect(calls[2]).toEqual(calls[0]);
        expect(updateConversation).toHaveBeenCalledTimes(1);

        await act(async () => { await vi.advanceTimersByTimeAsync(750); });
        await act(async () => { Player.latest.onloadedmetadata?.(); });
        expect(vm.state).toBe('voicing');
        expect(vm.displayText).toBe('');
        expect(vm.error).toBe('');
        await act(async () => { beginPlayback(); });
        expect(vm.state).toBe('playing');
        expect(vm.displayText).toBe('Which');
        expect(vm.error).toBe('');
    });

    it('shows the saved reply only after voice preparation fails definitively', async () => {
        vi.useFakeTimers();
        vi.mocked(api.speech).mockRejectedValue(new ApiError('Gateway', 504, true));

        await act(async () => { void vm.send('message', 'Hello.'); });
        expect(vm.state).toBe('voicing');
        expect(vm.displayText).toBe('');
        expect(vm.error).toBe('');
        await act(async () => { await vi.advanceTimersByTimeAsync(750); });
        expect(vm.displayText).toBe('Which music do you like?');
        expect(vm.error).toContain('A resposta foi salva.');
        expect(vm.retryKind).toBe('voice');
        expect(api.speech).toHaveBeenCalledTimes(2);
        expect(api.turn).toHaveBeenCalledTimes(1);
        expect(updateConversation).toHaveBeenCalledTimes(1);
    });

    it('pauses capture and its clock, then resumes the same recording without sending', async () => {
        vi.useFakeTimers();
        await act(async () => { await vm.microphone(); });
        await act(async () => { vi.advanceTimersByTime(3000); });
        expect(vm.recordedSeconds).toBe(3);
        await act(async () => { vm.recording.pause(); });
        expect(vm.state).toBe('recording-paused');
        expect(Recorder.instances[0].state).toBe('paused');
        await act(async () => { vi.advanceTimersByTime(20_000); });
        expect(vm.recordedSeconds).toBe(3);
        await act(async () => { await vm.send('message', 'Do not send while paused'); });
        expect(api.turn).not.toHaveBeenCalled();
        await act(async () => { vm.recording.resume(); });
        await act(async () => { vi.advanceTimersByTime(2000); });
        expect(vm.recordedSeconds).toBe(5);
        expect(Recorder.instances).toHaveLength(1);
        await act(async () => { await vm.microphone(); });
        expect(vm.state).toBe('recording-ready');
        expect(api.transcribe).not.toHaveBeenCalled();
    });

    it('restarts from zero and ignores late events from the discarded recording', async () => {
        vi.useFakeTimers();
        await act(async () => { await vm.microphone(); });
        const first = Recorder.instances[0];
        first.data = 'discard this attempt';
        const lateStop = first.onstop;
        await act(async () => { vi.advanceTimersByTime(4000); vm.recording.pause(); });
        await act(async () => { await vm.restartRecording(); });
        expect(first.state).toBe('inactive');
        expect(vm.recordedSeconds).toBe(0);
        expect(vm.state).toBe('recording');
        expect(Recorder.instances).toHaveLength(2);
        await act(async () => { lateStop?.(); });
        expect(vm.state).toBe('recording');
        Recorder.instances[1].data = 'the replacement attempt';
        await act(async () => { await vm.microphone(); });
        expect(await vm.recording.blob!.text()).toBe('the replacement attempt');
        expect(api.transcribe).not.toHaveBeenCalled();
        await act(async () => { await vm.sendRecording(); });
        expect(await vi.mocked(api.transcribe).mock.calls[0][1].text()).toBe('the replacement attempt');
    });

    it('restarts a finished draft and releases its preview URL', async () => {
        const revoke = vi.spyOn(URL, 'revokeObjectURL');
        try {
            await act(async () => { await vm.microphone(); });
            await act(async () => { await vm.microphone(); });
            const originalUrl = vm.recording.url;
            await act(async () => { await vm.restartRecording(); });
            expect(revoke).toHaveBeenCalledWith(originalUrl);
            expect(vm.recording.blob).toBeNull();
            expect(vm.recording.url).toBe('');
            expect(vm.state).toBe('recording');
            expect(api.transcribe).not.toHaveBeenCalled();
        } finally {
            revoke.mockRestore();
        }
    });

    it('stops at the duration limit for review without uploading or sending a turn', async () => {
        vi.useFakeTimers();
        await act(async () => { await vm.microphone(); });
        await act(async () => { vi.advanceTimersByTime(120_000); });
        expect(vm.state).toBe('recording-ready');
        expect(vm.recordedSeconds).toBe(120);
        expect(vm.recording.notice).toContain('Limite de tempo');
        expect(api.transcribe).not.toHaveBeenCalled();
        expect(api.turn).not.toHaveBeenCalled();
        expect(stopTrack).toHaveBeenCalledTimes(1);
    });

    it('stops at the size limit for review without uploading', async () => {
        await act(async () => { await vm.microphone(); });
        await act(async () => {
            Recorder.instances[0].ondataavailable?.({ data: new Blob([new Uint8Array(7_800_000)]) });
        });
        expect(vm.state).toBe('recording-ready');
        expect(vm.recording.notice).toContain('Limite de tamanho');
        expect(api.transcribe).not.toHaveBeenCalled();
    });

    it('discards a paused recording and lets the user switch to text', async () => {
        await act(async () => { await vm.microphone(); });
        await act(async () => { vm.recording.pause(); });
        await act(async () => { vm.discardRecording(); });
        expect(vm.state).toBe('idle');
        expect(vm.hasRecording).toBe(false);
        expect(stopTrack).toHaveBeenCalledTimes(1);
        expect(api.transcribe).not.toHaveBeenCalled();
        await act(async () => { await vm.send('message', 'I prefer to type.'); });
        expect(api.turn).toHaveBeenCalledTimes(1);
    });

    it('discards a pending permission request even if the browser resolves it later', async () => {
        let grant!: (value: unknown) => void;
        capture.mockImplementationOnce(() => new Promise((resolve) => { grant = resolve; }));
        await act(async () => { void vm.microphone(); });
        expect(vm.state).toBe('permission');
        await act(async () => { vm.discardRecording(); });
        await act(async () => { grant({ getTracks: () => [{ stop: stopTrack }] }); });
        expect(vm.state).toBe('idle');
        expect(Recorder.instances).toHaveLength(0);
        expect(stopTrack).toHaveBeenCalledTimes(1);
        expect(api.transcribe).not.toHaveBeenCalled();
    });

    it('blocks duplicate uploads when send is clicked twice', async () => {
        await act(async () => { await vm.microphone(); });
        await act(async () => { await vm.microphone(); });
        await act(async () => { await Promise.all([vm.sendRecording(), vm.sendRecording()]); });
        expect(api.transcribe).toHaveBeenCalledTimes(1);
        expect(api.turn).toHaveBeenCalledTimes(1);
    });
});
