import { useCallback, useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { diagnosticRecovery, diagnosticSpeechStarted, diagnosticAutoplay, diagnosticRetry, type RecoveryReason } from '../services/diagnostics';
import type { Conversation, ConversationState, Message, SpeechStream } from '../models/types';
import { api, ApiError } from '../services/api';
import { revealedText, speechAlignment, speechCues } from '../services/reveal';
import { decodedAudio, MAX_REPLAY_BYTES, progressiveSpeech, speechEvents } from '../services/speechStream';
import { useAudioRecorder } from './useAudioRecorder';
import { prepareBrowserSpeech, type BrowserSpeech, type BrowserSpeechFactory } from '../services/browserSpeech';
import { acknowledgeTurns, deliverTurn, discardRejectedTurn, makeTurn, pendingTurns, putTurn, watchConversation,
    type PendingTurn } from '../services/conversationOutbox';

type Pending = {
    action: 'message' | 'start' | 'regenerate' | 'topic';
    text: string;
    id: string;
    version: number;
};

type Replay = { blob: Blob; cues: ReturnType<typeof speechCues>; incremental: boolean };
const INTERACTION_MS = 240_000;
const RECENT_MESSAGES = 40;

export function mergeTurn(current: Conversation, incoming: Conversation): Conversation {
    if (!incoming.delta) return incoming;
    const original = current.messages ?? [];
    const delta = new Map(incoming.messages?.map(message => [message.id, message]));
    const messages = original.map(message => {
        const replacement = delta.get(message.id);
        delta.delete(message.id);
        return replacement ?? message;
    });
    messages.push(...delta.values());
    const recent = messages.slice(-RECENT_MESSAGES);
    return { ...incoming, delta: false, messages: recent,
        history_before: recent.length < messages.length ? recent[0].sequence : current.history_before };
}

function waitToRetry(delay: number, signal: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); };
        if (signal.aborted) return reject(new DOMException('Aborted', 'AbortError'));
        const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, delay);
        signal.addEventListener('abort', abort, { once: true });
    });
}

function playbackMark(name: string) {
    performance.clearMarks(name);
    performance.mark(name);
}

export function useConversationViewModel(
    conversation: Conversation,
    onUpdate: (c: Conversation) => void,
    maxSeconds = 120,
) {
    const [state, setState] = useState<ConversationState>('idle');
    const [error, setError] = useState('');
    const [text, setText] = useState('');
    const recording = useAudioRecorder(maxSeconds);
    const [revealed, setRevealed] = useState('');
    const [progress, setProgress] = useState(0);
    const [speechMessage, setSpeechMessage] = useState<Message | null>(null);
    const [pendingReplyId, setPendingReplyId] = useState<string | null>(null);
    const activeSpeech = useRef<{
        key: string;
        content: string;
        cues: ReturnType<typeof speechCues>;
        started: boolean;
        incremental: boolean;
        delivered: boolean;
        newReply: boolean;
    } | null>(null);
    const [retryKind, setRetryKind] = useState<'turn' | 'voice' | 'upload' | null>(null);
    const audio = useRef<HTMLAudioElement | null>(null);
    const browserAudio = useRef<{ key: string; player: BrowserSpeech } | null>(null);
    const preparedVoice = useRef<{ key: string; promise: Promise<BrowserSpeechFactory | null> } | null>(null);
    const browserApprovals = useRef(new Set<string>());
    const audioUrl = useRef('');
    const delivery = useRef<AbortController | null>(null);
    const playbackInteraction = useRef<string | undefined>(undefined);
    const lifetime = useRef(new AbortController());
    const replay = useRef(new Map<string, Replay>());
    const alive = useRef(true);
    const pending = useRef<Pending | null>(null);
    const durablePending = useRef<PendingTurn | null>(null);
    const [syncStatus, setSyncStatus] = useState('');
    const [recovering, setRecovering] = useState(Boolean(conversation.async_conversation && conversation.owner_id));
    const failedAudio = useRef<Blob | null>(null);
    const busyRef = useRef(false);
    const current = useRef(conversation);
    current.current = conversation;
    useEffect(() => {
        const controller = new AbortController();
        const key = conversation.language + '/' + conversation.snapshot.voice;
        const prepare = () => {
            preparedVoice.current = { key, promise: prepareBrowserSpeech(conversation.language, controller.signal, conversation.snapshot.voice)
                .then(factory => { if (!controller.signal.aborted) playbackMark('marai:voice-ready'); return factory; })
                .catch(() => null) };
        };
        prepare();
        globalThis.speechSynthesis?.addEventListener('voiceschanged', prepare);
        return () => { controller.abort(); preparedVoice.current = null;
            globalThis.speechSynthesis?.removeEventListener('voiceschanged', prepare); };
    }, [conversation.language, conversation.snapshot.voice]);
    const messages = conversation.messages ?? [];
    let lastMessage: Message | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant') {
            lastMessage = messages[i];
            break;
        }
    }
    const responseBusy = ['uploading', 'thinking', 'voicing'].includes(state);
    const busy = recovering || responseBusy || ['permission', 'stopping'].includes(recording.status);
    const recordingStates: Partial<Record<typeof recording.status, ConversationState>> = {
        permission: 'permission',
        recording: 'recording',
        paused: 'recording-paused',
        stopping: 'recording-stopping',
        ready: 'recording-ready',
    };
    const displayState = responseBusy
        ? state
        : recordingStates[recording.status] ?? (recording.error ? 'error' : state);

    const detachPlayer = useCallback(() => {
        if (audio.current) {
            // Retired players must not overwrite the state of a new recording or reply.
            audio.current.onended = null;
            audio.current.ontimeupdate = null;
            audio.current.onloadedmetadata = null;
            audio.current.onseeked = null;
            audio.current.onerror = null;
            audio.current.pause();
            audio.current.src = '';
            audio.current = null;
        }
        activeSpeech.current = null;
        if (audioUrl.current) {
            URL.revokeObjectURL(audioUrl.current);
            audioUrl.current = '';
        }
    }, []);

    const stopAudio = useCallback(() => {
        delivery.current?.abort();
        delivery.current = null;
        playbackInteraction.current = undefined;
        const native = browserAudio.current;
        browserAudio.current = null;
        native?.player.cancel();
        detachPlayer();
    }, [detachPlayer]);

    useEffect(() => {
        alive.current = true;
        const controller = new AbortController();
        lifetime.current = controller;
        const cache = replay.current;
        const approvals = browserApprovals.current;
        return () => {
            alive.current = false;
            controller.abort();
            stopAudio();
            cache.clear();
            approvals.clear();
        };
    }, [stopAudio]);

    useEffect(() => {
        const owner = conversation.owner_id;
        if (!conversation.async_conversation || !owner) return;
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let checks = 0;
        const recover = async (force = false, reason: RecoveryReason = 'open') => {
            if (controller.signal.aborted) return;
            diagnosticRecovery(reason);
            if (busyRef.current) {
                diagnosticRecovery(reason, true);
                // One bounded deferred check after a local write, including when
                // that write completed while speech was still starting.
                clearTimeout(timer);
                timer = setTimeout(() => { void recover(true, 'deferred'); }, 3000);
                return;
            }
            try {
                const waiting = await pendingTurns(owner, conversation.id);
                if (controller.signal.aborted) return;
                if (!force && !waiting.length) {
                    setRecovering(false);
                    setSyncStatus((current.current.persisted_version ?? 0) >= current.current.version
                        ? 'Histórico sincronizado.' : 'Histórico protegido. Sincronizando em segundo plano.');
                    return;
                }
                const latest = await api.conversation(conversation.id, { signal: controller.signal, diagnosticReason: reason });
                if (controller.signal.aborted) return;
                await acknowledgeTurns(owner, conversation.id, latest.persisted_version ?? -1);
                if (latest.version > current.current.version) {
                    current.current = latest;
                    const last = latest.messages?.at(-1);
                    const playback = last?.role === 'assistant' ? play(last, true) : null;
                    onUpdate(latest);
                    await playback;
                }
                const entries = await pendingTurns(owner, conversation.id);
                if (controller.signal.aborted) return;
                const unsent = entries.find(entry => !entry.result);
                if (unsent && !busyRef.current) {
                    durablePending.current = unsent;
                    await sendDurable(unsent.action, unsent.text, unsent.audio, true);
                } else {
                    setSyncStatus(entries.length ? 'Histórico aguardando sincronização.' : 'Histórico sincronizado.');
                }
                if (entries.length && checks < 5) {
                    clearTimeout(timer);
                    timer = setTimeout(() => { checks++; void recover(true, 'poll'); }, [3000, 10000, 30000, 60000, 120000][checks]);
                }
            } catch {
                // Keep the durable outbox. A future online/open event recovers it;
                // unrelated synchronization errors must not interrupt speech.
                if (!controller.signal.aborted) setSyncStatus('Envios protegidos neste navegador. A sincronização será retomada.');
            } finally { if (!controller.signal.aborted) setRecovering(false); }
        };
        const online = (event: Event) => { checks = 0; void recover(true, event.type === 'focus' ? 'focus' : 'online'); };
        const unsubscribe = watchConversation((otherOwner, cid, source) => {
            if (owner === otherOwner && cid === conversation.id) void recover(true, source === 'broadcast' ? 'other-tab' : 'outbox');
        });
        window.addEventListener('online', online);
        window.addEventListener('focus', online);
        void recover();
        return () => { controller.abort(); clearTimeout(timer); unsubscribe();
            window.removeEventListener('online', online); window.removeEventListener('focus', online); };
        // The lifetime belongs to this account/conversation, not each new reply.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [conversation.id, conversation.owner_id, conversation.async_conversation]);

    async function requestWithRecovery<T>(request: (remaining: number) => Promise<T>, deadline: number, signal: AbortSignal): Promise<T> {
        let retriedTransport = false;
        for (let attempt = 0; ; attempt++) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const remaining = deadline - performance.now();
            if (remaining <= 0) throw new ApiError('A interação demorou demais. Tente novamente.', 504);
            try {
                return await request(remaining);
            } catch (error) {
                if (signal.aborted || attempt >= (current.current.async_conversation ? 16 : 5) || !(error instanceof ApiError)) throw error;
                if (!error.retryAfter) {
                    if (retriedTransport || !error.retryable) throw error;
                    retriedTransport = true;
                }
                const delay = Math.max(error.retryAfter * 1000, Math.min(15000, 750 * 2 ** attempt));
                if (performance.now() + delay >= deadline) throw error;
                diagnosticRetry(durablePending.current?.id ?? pending.current?.id ?? playbackInteraction.current, attempt+1, error.status);
                await waitToRetry(delay, signal);
            }
        }
    }

    const syncPlayback = useCallback(() => {
        const player = audio.current;
        const speech = activeSpeech.current;
        if (!alive.current || !player || !speech?.started) return;
        const { currentTime, duration } = player;
        const ended = player.ended && speech.delivered;
        const spoken = speech.cues.length
            ? revealedText(speech.content, currentTime, duration, speech.cues, !speech.incremental)
            : '';
        setRevealed(ended ? speech.content : spoken);
        const playbackProgress =
            Number.isFinite(duration) && duration > 0 && Number.isFinite(currentTime)
                ? Math.max(0, Math.min(1, currentTime / duration))
                : 0;
        setProgress(ended ? 1 : playbackProgress);
    }, []);

    useEffect(() => {
        if (state !== 'playing' || browserAudio.current) return;
        let lastUpdate = Number.NEGATIVE_INFINITY;
        const update = (time: number) => {
            if (time - lastUpdate >= 32) {
                syncPlayback();
                lastUpdate = time;
            }
            frame = requestAnimationFrame(update);
        };
        let frame = requestAnimationFrame(update);
        return () => cancelAnimationFrame(frame);
    }, [state, syncPlayback]);

    function pauseAudio() {
        if (busyRef.current || recording.hasDraft()) return;
        if (browserAudio.current) {
            setState('paused');
            browserAudio.current.player.pause();
            return;
        }
        if (!audio.current) return;
        audio.current.pause();
        syncPlayback();
        setState('paused');
    }

    function failSpeech(content: string, message: string) {
        stopAudio();
        busyRef.current = false;
        setState('error');
        setError(message);
        setRetryKind('voice');
        setRevealed(content);
        setPendingReplyId(null);
    }

    async function startPlayback(player: HTMLAudioElement, mediaFailure?: () => void) {
        const speech = activeSpeech.current;
        if (!speech) return;
        setError('');
        try {
            await player.play();
            if (!alive.current || player !== audio.current) return;
            if (!speech.started) diagnosticSpeechStarted(playbackInteraction.current);
            if (!speech.started && speech.newReply) {
                playbackMark('marai:speech-playing');
                speech.newReply = false;
            }
            speech.started = true;
            syncPlayback();
            setState('playing');
        } catch (error) {
            if (!alive.current || player !== audio.current) return;
            if (error instanceof DOMException && error.name === 'NotAllowedError') {
                diagnosticAutoplay(playbackInteraction.current);
                setState('paused');
                setError('Clique em Continuar para iniciar a reprodução do áudio.');
            } else if (mediaFailure) {
                mediaFailure();
            } else {
                failSpeech(speech.content, 'Não foi possível reproduzir. Tente ouvir novamente.');
            }
        }
    }

    async function continueAudio() {
        if (browserAudio.current && !busyRef.current && !recording.hasDraft()) {
            setError('');
            setState(browserAudio.current.player.started ? 'playing' : 'voicing');
            browserAudio.current.player.resume();
            return;
        }
        const player = audio.current;
        if (!player || busyRef.current || recording.hasDraft()) return;
        await startPlayback(player);
    }

    async function restartAudio() {
        const player = audio.current;
        const speech = activeSpeech.current;
        if (busyRef.current || recording.hasDraft()) return;
        if (browserAudio.current && state !== 'error') {
            setRevealed('');
            setProgress(0);
            setError('');
            setState('voicing');
            busyRef.current = true;
            browserAudio.current.player.restart();
            return;
        }
        if (!player || !speech || state === 'error') {
            if (state === 'error') stopAudio();
            await play();
            return;
        }
        speech.started = false;
        player.pause();
        player.currentTime = 0;
        setProgress(0);
        setRevealed('');
        await continueAudio();
    }

    function attachPlayer(player: HTMLAudioElement, url: string, message: Message, key: string,
        cues: Replay['cues'], newReply: boolean, incremental: boolean, mediaFailure?: () => void) {
        audioUrl.current = url;
        audio.current = player;
        activeSpeech.current = { key, content: message.content, cues, started: false,
            incremental, delivered: !mediaFailure, newReply };
        const syncCurrentPlayer = () => {
            if (player === audio.current) syncPlayback();
        };
        player.ontimeupdate = syncCurrentPlayer;
        player.onloadedmetadata = syncCurrentPlayer;
        player.onseeked = syncCurrentPlayer;
        player.onended = () => {
            if (alive.current && player === audio.current && activeSpeech.current?.delivered) {
                setState('idle');
                setRevealed(message.content);
                setProgress(1);
                setPendingReplyId(null);
            }
        };
        player.onerror = () => {
            if (!alive.current || player !== audio.current) return;
            if (mediaFailure) mediaFailure();
            else failSpeech(message.content, 'Não foi possível reproduzir. Tente ouvir novamente.');
        };
    }

    function remember(key: string, entry: Replay) {
        if (entry.blob.size > MAX_REPLAY_BYTES) return;
        const cache = replay.current;
        cache.set(key, entry);
        let size = [...cache.values()].reduce((total, item) => total + item.blob.size, 0);
        while (size > MAX_REPLAY_BYTES || cache.size > 3) {
            const oldest = cache.keys().next().value!;
            size -= cache.get(oldest)!.blob.size;
            cache.delete(oldest);
        }
    }

    async function playBlob(entry: Replay, message: Message, key: string, newReply: boolean, offset = 0, paused = false) {
        const url = URL.createObjectURL(entry.blob);
        const player = new Audio(url);
        attachPlayer(player, url, message, key, entry.cues, newReply, entry.incremental);
        if (offset > 0) player.currentTime = offset;
        if (paused) setState('paused');
        else await startPlayback(player);
    }

    async function playStream(result: SpeechStream, message: Message, key: string, newReply: boolean, controller: AbortController) {
        const alignment = speechAlignment(message.content);
        const chunks: Uint8Array<ArrayBuffer>[] = [];
        let bytes = 0;
        let playRequested = false;
        let offset = 0;
        let paused = false;
        let completedAudio: Replay | null = null;
        let progressive = progressiveSpeech(controller.signal);
        const fallback = () => {
            offset = audio.current?.currentTime ?? 0;
            paused = !!activeSpeech.current?.started && !!audio.current?.paused;
            detachPlayer();
            progressive = null;
            setState('voicing');
            if (completedAudio) void playBlob(completedAudio, message, key, false, offset, paused);
        };
        if (progressive) attachPlayer(progressive.player, progressive.url, message, key, alignment.cues, newReply, true, fallback);
        for await (const event of speechEvents(result)) {
            if (controller.signal.aborted || delivery.current !== controller) return;
            if (event.type === 'timings-invalid') alignment.invalidate();
            if (event.type !== 'chunk') continue;
            alignment.append(event.timings);
            if (!event.audio) continue;
            if (!bytes && newReply) playbackMark('marai:speech-first-fragment');
            const chunk = decodedAudio(event.audio);
            bytes += chunk.byteLength;
            if (bytes > MAX_REPLAY_BYTES) throw new Error('O áudio ultrapassou o tamanho permitido.');
            chunks.push(chunk);
            if (progressive) {
                try {
                    await progressive.append(chunk);
                } catch {
                    if (controller.signal.aborted || delivery.current !== controller) return;
                    if (progressive) fallback();
                }
                if (progressive && !playRequested && alignment.cues.length &&
                        progressive.player.buffered.length && progressive.player.buffered.end(0) >= 0.3) {
                    playRequested = true;
                    busyRef.current = false;
                    void startPlayback(progressive.player, fallback);
                }
            }
        }
        if (controller.signal.aborted || delivery.current !== controller) return;
        if (!bytes) throw new Error('O serviço de voz não retornou áudio.');
        const entry = { blob: new Blob(chunks, { type: 'audio/mpeg' }), cues: alignment.cues, incremental: true };
        remember(key, entry);
        if (progressive) {
            try {
                if (activeSpeech.current) activeSpeech.current.delivered = true;
                progressive.finish();
            } catch {
                fallback();
            }
        }
        if (!progressive) await playBlob(entry, message, key, newReply, offset, paused);
        else if (!playRequested) await startPlayback(progressive.player);
        else {
            // A later decoder failure can use the complete copy without
            // asking Speechify to synthesize the response again.
            completedAudio = entry;
        }
    }

    async function play(message = lastMessage, newReply = false, deadline = performance.now() + 75_000, interaction?: string, skipBrowser = false) {
        if (!message || busyRef.current || recording.hasDraft()) return;
        const key = JSON.stringify([message.id, message.revision, message.content,
            conversation.language, conversation.snapshot.voice, conversation.level, conversation.voice_version]);
        if ((audio.current && activeSpeech.current?.key === key || browserAudio.current?.key === key) && state !== 'error') {
            await restartAudio();
            return;
        }
        busyRef.current = true;
        recording.discard();
        stopAudio();
        const controller = new AbortController();
        playbackInteraction.current = interaction;
        delivery.current = controller;
        setState('voicing');
        setError('');
        setRetryKind(null);
        setSpeechMessage(message);
        setPendingReplyId(newReply ? message.id : null);
        setRevealed('');
        setProgress(0);
        try {
            const selected = preparedVoice.current;
            const native = skipBrowser ? null : await (selected?.key === conversation.language + '/' + conversation.snapshot.voice
                ? selected.promise : prepareBrowserSpeech(conversation.language, controller.signal, conversation.snapshot.voice));
            if (!alive.current || delivery.current !== controller) return;
            if (native) {
                if (current.current.async_conversation && message.native_speech === false) {
                    failSpeech(message.content, 'Esta resposta não está liberada para leitura. Você pode continuar por texto.');
                    return;
                }
                if ((!current.current.async_conversation || message.native_speech === undefined) && !browserApprovals.current.has(key)) {
                    const approved = await requestWithRecovery(remaining => api.authorizeBrowserSpeech(
                        conversation.id, message.id, message.revision,
                        { timeout: Math.min(remaining, 65_000), signal: controller.signal, interaction },
                    ), deadline, controller.signal);
                    if (!alive.current || delivery.current !== controller) return;
                    if (approved.text !== message.content || approved.revision !== message.revision ||
                            approved.language !== conversation.language || approved.level !== conversation.level) {
                        throw new ApiError('A resposta mudou. Recarregue a conversa para ouvi-la.', 409);
                    }
                    const approvals = browserApprovals.current;
                    approvals.add(key);
                    while (approvals.size > 3) approvals.delete(approvals.values().next().value!);
                }
                let player: BrowserSpeech;
                let started = false;
                const active = () => alive.current && delivery.current === controller && browserAudio.current?.player === player;
                player = native(message.content, conversation.level, {
                    start: () => {
                        if (!active()) return;
                        if (!started) diagnosticSpeechStarted(interaction);
                        if (!started && newReply) playbackMark('marai:speech-playing');
                        started = true;
                        busyRef.current = false;
                        setError('');
                        setState('playing');
                    },
                    progress: end => {
                        if (!active()) return;
                        // Commit the sentence before speechSynthesis.speak()
                        // can start its audio. This runs once per sentence.
                        flushSync(() => {
                            setRevealed(message.content.slice(0, end));
                            setProgress(end / message.content.length);
                        });
                    },
                    end: () => {
                        if (!active()) return;
                        busyRef.current = false;
                        setRevealed(message.content);
                        setProgress(1);
                        setPendingReplyId(null);
                        setState('idle');
                    },
                    error: (code, spoken) => {
                        if (!active()) return;
                        busyRef.current = false;
                        if (code === 'not-allowed' && !spoken) {
                            diagnosticAutoplay(interaction);
                            setState('paused');
                            setError('Clique em Continuar para iniciar a reprodução do áudio.');
                        } else if (!spoken && !current.current.async_conversation && !current.current.native_voice_only) {
                            browserAudio.current = null;
                            player.cancel();
                            void play(message, newReply, deadline, interaction, true);
                        } else {
                            failSpeech(message.content, 'A leitura foi interrompida. Tente ouvir novamente.');
                        }
                    },
                });
                browserAudio.current = { key, player };
                player.start();
                return;
            }
            if (current.current.async_conversation || current.current.native_voice_only) {
                failSpeech(message.content, 'A voz deste idioma não está disponível no navegador. Você pode continuar por texto.');
                return;
            }
            const cached = replay.current.get(key);
            if (cached) {
                await playBlob(cached, message, key, newReply);
                return;
            }
            const result = await requestWithRecovery(remaining => api.speech(conversation.id, message.id, message.revision,
                { timeout: Math.min(remaining, 75_000), signal: controller.signal, interaction }), deadline, controller.signal);
            if (!alive.current || delivery.current !== controller) {
                if ('stream' in result) {
                    result.release();
                    await result.stream.cancel().catch(() => undefined);
                }
                return;
            }
            if ('stream' in result) {
                await playStream(result, message, key, newReply, controller);
            } else {
                if (newReply) playbackMark('marai:speech-first-fragment');
                const entry = { blob: new Blob([decodedAudio(result.audio)], { type: result.mime }),
                    cues: speechCues(message.content, result.timings), incremental: false };
                remember(key, entry);
                await playBlob(entry, message, key, newReply);
            }
        } catch (error) {
            if (alive.current && delivery.current === controller) {
                const detail = error instanceof ApiError && error.retryable
                    ? 'A resposta foi salva. Não foi possível carregar o áudio. Tente ouvir novamente.'
                    : (error as Error).message;
                failSpeech(message.content, detail);
            }
        } finally {
            if (delivery.current === controller) busyRef.current = false;
        }
    }

    async function sendDurable(action: Pending['action'], content: string, blob?: Blob, retry = false) {
        if (busyRef.current || !current.current.owner_id) return;
        if (current.current.awaiting_user && action !== 'message') return;
        if (durablePending.current && !retry) {
            setError('Há um envio pendente. Use Tentar novamente para recuperá-lo antes de continuar.');
            setState('error'); setRetryKind('turn'); return;
        }
        busyRef.current = true;
        stopAudio();
        setState(blob ? 'uploading' : 'thinking');
        setError(''); setRetryKind(null);
        const signal = lifetime.current.signal;
        const deadline = performance.now() + INTERACTION_MS;
        playbackMark('marai:interaction-start');
        try {
            let operation = retry ? durablePending.current : null;
            if (!operation) operation = makeTurn(current.current.owner_id, conversation.id,
                crypto.randomUUID(), action, content, current.current.version, blob);
            durablePending.current = operation;
            await putTurn(operation);
            setSyncStatus('Envio protegido. Aguardando confirmação do histórico.');
            const incoming = await requestWithRecovery(remaining => deliverTurn(operation!, signal, Math.min(remaining, 190000)), deadline, signal);
            if (!alive.current) return;
            const result = incoming.version >= current.current.version ? mergeTurn(current.current, incoming) : current.current;
            current.current = result;
            durablePending.current = null;
            failedAudio.current = null;
            recording.discard();
            setText('');
            busyRef.current = false;
            const last = result.messages?.at(-1);
            const playback = last?.role === 'assistant' ? play(last, true, deadline, operation.id) : null;
            onUpdate(result);
            setSyncStatus((result.persisted_version ?? 0) >= result.version ? 'Histórico sincronizado.' : 'Histórico protegido. Sincronizando em segundo plano.');
            await playback;
        } catch (error) {
            if (!alive.current) return;
            if (error instanceof ApiError && durablePending.current && (
                [413, 415, 422].includes(error.status) || error.status === 409 && !error.retryAfter && action !== 'message')) {
                try {
                    // Only definitive rejection: uncertain network outcomes stay
                    // recoverable under their original operation identifier.
                    await discardRejectedTurn(durablePending.current);
                    durablePending.current = null;
                    if (error.status === 409) {
                        const latest = await api.conversation(conversation.id, { signal, diagnosticReason: 'conflict' });
                        if (alive.current) { current.current = latest; onUpdate(latest); }
                    }
                } catch { /* Keep the original error and input available. */ }
            }
            setError((error as Error).message);
            setState('error'); setRetryKind(durablePending.current ? 'turn' : null);
        } finally { busyRef.current = false; }
    }

    async function send(action: Pending['action'], content = '', retry = false, deadline = performance.now() + INTERACTION_MS, audioInteraction?: string) {
        if (current.current.async_conversation) return sendDurable(action, content, undefined, retry);
        if (current.current.awaiting_user && action !== 'message') return;
        if (busyRef.current || recording.hasDraft()) return;
        busyRef.current = true;
        recording.discard();
        stopAudio();
        setState('thinking');
        setError('');
        setRetryKind(null);
        if (!retry || !pending.current)
            pending.current = {
                action,
                text: content,
                id: audioInteraction ?? crypto.randomUUID(),
                version: current.current.version,
            };
        const operation = pending.current;
        const signal = lifetime.current.signal;
        if (!audioInteraction) playbackMark('marai:interaction-start');
        let result: Conversation;
        try {
            const incoming = await requestWithRecovery(remaining => api.turn(
                conversation.id,
                operation.action,
                operation.text,
                operation.version,
                operation.id,
                { timeout: Math.min(remaining, 190_000), signal, interaction: operation.id },
            ), deadline, signal);
            result = mergeTurn(current.current, incoming);
        } catch (error) {
            if (!alive.current) return;
            if (error instanceof ApiError && error.status === 409 && !error.retryAfter) {
                pending.current = null;
                try {
                    const refreshed = await api.conversation(conversation.id, { signal, diagnosticReason: 'conflict' });
                    if (!alive.current) return;
                    onUpdate(refreshed);
                } catch {
                    /* Original error remains visible. */
                }
            }
            if (!alive.current) return;
            setError(error instanceof ApiError && error.retryable
                ? 'Não foi possível confirmar o envio da resposta. Tente novamente.'
                : (error as Error).message);
            setState('error');
            setRetryKind(pending.current ? 'turn' : null);
            return;
        } finally {
            busyRef.current = false;
        }
        if (!alive.current) return;
        current.current = result;
        pending.current = null;
        if (action === 'message') setText('');
        const last = result.messages?.at(-1);
        // Set up the hidden speech before publishing the new message to the view.
        const playback = last?.role === 'assistant' ? play(last, true, deadline, operation.id) : null;
        if (!playback) setState('idle');
        onUpdate(result);
        await playback;
    }

    async function upload(blob: Blob) {
        if (current.current.async_conversation) return sendDurable('message', '', blob);
        if (busyRef.current) return;
        busyRef.current = true;
        setState('uploading');
        setError('');
        setRetryKind(null);
        failedAudio.current = blob;
        const deadline = performance.now() + INTERACTION_MS;
        const interaction = crypto.randomUUID();
        const signal = lifetime.current.signal;
        playbackMark('marai:interaction-start');
        let transcript: string;
        try {
            const result = await requestWithRecovery(remaining => api.transcribe(conversation.id, blob,
                { timeout: Math.min(remaining, 65_000), signal, interaction }), deadline, signal);
            transcript = result.text;
        } catch (error) {
            if (alive.current) {
                setError(error instanceof ApiError && error.retryable
                    ? 'Não foi possível transcrever o áudio. Sua gravação está pronta para tentar novamente.'
                    : (error as Error).message);
                setState('error');
                setRetryKind('upload');
            }
            return;
        } finally {
            busyRef.current = false;
        }
        if (!alive.current) return;
        setText(transcript);
        failedAudio.current = null;
        recording.discard();
        await send('message', transcript, false, deadline, interaction);
    }

    async function microphone() {
        if (['recording', 'paused'].includes(recording.status)) {
            recording.stop();
            return;
        }
        if (busyRef.current || recording.hasDraft()) return;
        await restartRecording();
    }

    async function restartRecording() {
        if (busyRef.current) return;
        stopAudio();
        setState('idle');
        setError('');
        setRetryKind(null);
        failedAudio.current = null;
        await recording.start();
    }

    function discardRecording() {
        if (busyRef.current) return;
        recording.discard();
        failedAudio.current = null;
        setRetryKind(null);
        setError('');
        setState('idle');
    }

    async function sendRecording() {
        if (recording.status !== 'ready' || !recording.blob || busyRef.current) return;
        await upload(recording.blob);
    }

    async function toggleAudio() {
        if (state === 'playing' && (audio.current || browserAudio.current)) pauseAudio();
        else if (state === 'paused' && (audio.current || browserAudio.current)) await continueAudio();
        else if (audio.current && activeSpeech.current || browserAudio.current) await restartAudio();
        else await play();
    }
    async function retry() {
        if (retryKind === 'voice') await play(speechMessage ?? lastMessage);
        else if (durablePending.current) await sendDurable(durablePending.current.action, durablePending.current.text, durablePending.current.audio, true);
        else if (retryKind === 'upload' && failedAudio.current) await upload(failedAudio.current);
        else if (pending.current) await send(pending.current.action, pending.current.text, true);
    }

    // A historical replay must show that message's text, rather than the latest reply.
    const displayText = recovering ? '' : speechMessage ? revealed : (lastMessage?.content ?? '');
    return {
        syncStatus,
        state: displayState,
        error: error || recording.error,
        text,
        setText,
        recordedSeconds: recording.seconds,
        recording,
        hasRecording: recording.hasDraft(),
        restartRecording,
        discardRecording,
        sendRecording,
        displayText,
        playbackText: speechMessage?.content || lastMessage?.content || '',
        pendingReplyId: recovering && lastMessage ? lastMessage.id : pendingReplyId,
        progress,
        busy,
        lastMessage,
        send,
        microphone,
        toggleAudio,
        pauseAudio,
        continueAudio,
        restartAudio,
        play,
        retry,
        retryKind,
    };
}
