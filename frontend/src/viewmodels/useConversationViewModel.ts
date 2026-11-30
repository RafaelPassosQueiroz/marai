import { useCallback, useEffect, useRef, useState } from 'react';
import type { Conversation, ConversationState, Message } from '../models/types';
import { api, ApiError } from '../services/api';
import { revealedText, speechCues } from '../services/reveal';
import { useAudioRecorder } from './useAudioRecorder';

type Pending = {
    action: 'message' | 'start' | 'regenerate' | 'topic';
    text: string;
    id: string;
    version: number;
};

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
        id: string;
        content: string;
        cues: ReturnType<typeof speechCues>;
        started: boolean;
    } | null>(null);
    const [retryKind, setRetryKind] = useState<'turn' | 'voice' | 'upload' | null>(null);
    const audio = useRef<HTMLAudioElement | null>(null);
    const audioUrl = useRef('');
    const alive = useRef(true);
    const pending = useRef<Pending | null>(null);
    const failedAudio = useRef<Blob | null>(null);
    const busyRef = useRef(false);
    const current = useRef(conversation);
    current.current = conversation;
    const messages = conversation.messages ?? [];
    const lastMessage = [...messages].reverse().find((m) => m.role === 'assistant');
    const responseBusy = ['uploading', 'thinking', 'voicing'].includes(state);
    const busy = responseBusy || ['permission', 'stopping'].includes(recording.status);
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

    const stopAudio = useCallback(() => {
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

    useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
            stopAudio();
        };
    }, [stopAudio]);

    async function requestWithRecovery<T>(request: () => Promise<T>): Promise<T> {
        let retried = false;
        for (;;) {
            try {
                return await request();
            } catch (error) {
                if (!alive.current || !(error instanceof ApiError)) throw error;
                if (!error.retryAfter) {
                    if (retried || !error.retryable) throw error;
                    retried = true;
                }
                await new Promise((resolve) => setTimeout(resolve, error.retryAfter * 1000 || 750));
                if (!alive.current) throw error;
            }
        }
    }

    const syncPlayback = useCallback(() => {
        const player = audio.current;
        const speech = activeSpeech.current;
        if (!alive.current || !player || !speech?.started) return;
        const { currentTime, duration, ended } = player;
        const spoken = speech.cues.length
            ? revealedText(speech.content, currentTime, duration, speech.cues)
            : '';
        setRevealed(ended ? speech.content : spoken);
        const playbackProgress =
            Number.isFinite(duration) && duration > 0 && Number.isFinite(currentTime)
                ? Math.max(0, Math.min(1, currentTime / duration))
                : 0;
        setProgress(ended ? 1 : playbackProgress);
    }, []);

    useEffect(() => {
        if (state !== 'playing') return;
        const update = () => {
            syncPlayback();
            frame = requestAnimationFrame(update);
        };
        let frame = requestAnimationFrame(update);
        return () => cancelAnimationFrame(frame);
    }, [state, syncPlayback]);

    function pauseAudio() {
        if (!audio.current || busyRef.current || recording.hasDraft()) return;
        audio.current.pause();
        syncPlayback();
        setState('paused');
    }

    function failSpeech(content: string, message: string) {
        stopAudio();
        setState('error');
        setError(message);
        setRetryKind('voice');
        setRevealed(content);
        setPendingReplyId(null);
    }

    async function startPlayback(player: HTMLAudioElement) {
        const speech = activeSpeech.current;
        if (!speech) return;
        setError('');
        try {
            await player.play();
            if (!alive.current || player !== audio.current) return;
            speech.started = true;
            syncPlayback();
            setState('playing');
        } catch (error) {
            if (!alive.current || player !== audio.current) return;
            if (error instanceof DOMException && error.name === 'NotAllowedError') {
                setState('paused');
                setError('Clique em Continuar para iniciar a reprodução do áudio.');
            } else {
                failSpeech(speech.content, 'Não foi possível reproduzir. Tente ouvir novamente.');
            }
        }
    }

    async function continueAudio() {
        const player = audio.current;
        if (!player || busyRef.current || recording.hasDraft()) return;
        await startPlayback(player);
    }

    async function restartAudio() {
        const player = audio.current;
        const speech = activeSpeech.current;
        if (busyRef.current || recording.hasDraft()) return;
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

    async function play(message = lastMessage, newReply = false) {
        if (!message || busyRef.current || recording.hasDraft()) return;
        if (audio.current && activeSpeech.current?.id === message.id && state !== 'error') {
            await restartAudio();
            return;
        }
        busyRef.current = true;
        recording.discard();
        stopAudio();
        setState('voicing');
        setError('');
        setRetryKind(null);
        setSpeechMessage(message);
        setPendingReplyId(newReply ? message.id : null);
        setRevealed('');
        setProgress(0);
        try {
            const result = await requestWithRecovery(() => api.speech(conversation.id, message.id));
            if (!alive.current) return;
            const binary = Uint8Array.from(atob(result.audio), (c) => c.charCodeAt(0));
            const url = URL.createObjectURL(new Blob([binary], { type: result.mime }));
            audioUrl.current = url;
            const player = new Audio(url);
            audio.current = player;
            const cues = speechCues(message.content, result.timings);
            activeSpeech.current = {
                id: message.id,
                content: message.content,
                cues,
                started: false,
            };
            const syncCurrentPlayer = () => {
                if (player === audio.current) syncPlayback();
            };
            player.ontimeupdate = syncCurrentPlayer;
            player.onloadedmetadata = syncCurrentPlayer;
            player.onseeked = syncCurrentPlayer;
            player.onended = () => {
                if (alive.current && player === audio.current) {
                    setState('idle');
                    setRevealed(message.content);
                    setProgress(1);
                    setPendingReplyId(null);
                }
            };
            player.onerror = () => {
                if (alive.current && player === audio.current) {
                    failSpeech(message.content, 'Não foi possível reproduzir. Tente ouvir novamente.');
                }
            };
            await startPlayback(player);
        } catch (error) {
            if (alive.current) {
                const detail = error instanceof ApiError && error.retryable
                    ? 'A resposta foi salva. Não foi possível carregar o áudio. Tente ouvir novamente.'
                    : (error as Error).message;
                failSpeech(message.content, detail);
            }
        } finally {
            busyRef.current = false;
        }
    }

    async function send(action: Pending['action'], content = '', retry = false) {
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
                id: crypto.randomUUID(),
                version: current.current.version,
            };
        const operation = pending.current;
        let result: Conversation;
        try {
            result = await requestWithRecovery(() => api.turn(
                conversation.id,
                operation.action,
                operation.text,
                operation.version,
                operation.id,
            ));
        } catch (error) {
            if (!alive.current) return;
            if (error instanceof ApiError && error.status === 409) {
                pending.current = null;
                try {
                    const refreshed = await api.conversation(conversation.id);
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
        const playback = last?.role === 'assistant' ? play(last, true) : null;
        if (!playback) setState('idle');
        onUpdate(result);
        await playback;
    }

    async function upload(blob: Blob) {
        if (busyRef.current) return;
        busyRef.current = true;
        setState('uploading');
        setError('');
        setRetryKind(null);
        failedAudio.current = blob;
        let transcript: string;
        try {
            const result = await requestWithRecovery(() => api.transcribe(conversation.id, blob));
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
        await send('message', transcript);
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
        if (state === 'playing' && audio.current) pauseAudio();
        else if (state === 'paused' && audio.current) await continueAudio();
        else if (audio.current && activeSpeech.current) await restartAudio();
        else await play();
    }
    async function retry() {
        if (retryKind === 'voice') await play(speechMessage ?? lastMessage);
        else if (retryKind === 'upload' && failedAudio.current) await upload(failedAudio.current);
        else if (pending.current) await send(pending.current.action, pending.current.text, true);
    }

    // A historical replay must show that message's text, rather than the latest reply.
    const displayText = speechMessage ? revealed : (lastMessage?.content ?? '');
    return {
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
        pendingReplyId,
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
