import { Volume2, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Conversation, Message, MessagePage } from '../models/types';
import { api } from '../services/api';

function mergeMessages(earlier: Message[], recent: Message[]) {
    const messages = new Map([...earlier, ...recent].map(message => [message.id, message]));
    return [...messages.values()].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0));
}

const TranscriptMessage = memo(function TranscriptMessage({ message, content, name, language, disabled, play }: {
    message: Message;
    content: string;
    name: string;
    language: string;
    disabled: boolean;
    play: (message: Message) => void;
}) {
    return (
        <article className={['transcript-message', message.role].join(' ')}>
            <strong>{message.role === 'user' ? 'Você' : name}</strong>
            <p lang={language}>{content}</p>
            {message.role === 'assistant' && <button className="text-button" disabled={disabled} onClick={() => play(message)}>
                <Volume2 size={14} /> Ouvir
            </button>}
        </article>
    );
});

export function TranscriptPanel({ conversation, messages, pendingReplyId, spoken, disabled, onPlay, onClose }: {
    conversation: Conversation;
    messages: Message[];
    pendingReplyId: string | null;
    spoken: string;
    disabled: boolean;
    onPlay: (message: Message) => void;
    onClose: () => void;
}) {
    const [older, setOlder] = useState<MessagePage | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const active = useRef<AbortController | null>(null);
    const previous = useRef(messages);
    const newestPlay = useRef(onPlay);
    newestPlay.current = onPlay;
    const play = useCallback((message: Message) => newestPlay.current(message), []);
    useEffect(() => () => active.current?.abort(), []);

    const earliest = messages[0]?.sequence;
    useEffect(() => {
        if (earliest !== undefined) {
            const dropped = previous.current.filter(message => message.sequence !== undefined && message.sequence < earliest);
            if (dropped.length) setOlder(value => value && ({ ...value, messages: mergeMessages(value.messages, dropped) }));
        }
        previous.current = messages;
    }, [messages, earliest]);
    const gapBefore = useMemo(() => {
        if (!older || earliest === undefined) return undefined;
        let previousSequence = earliest;
        for (let i = older.messages.length - 1; i >= 0; i--) {
            const sequence = older.messages[i].sequence;
            if (sequence === undefined || sequence >= previousSequence) continue;
            if (sequence + 1 < previousSequence) return previousSequence;
            previousSequence = sequence;
        }
        return undefined;
    }, [older, earliest]);
    const before = gapBefore ?? (older ? older.history_before : conversation.history_before);
    const transcript = useMemo(() => older ? mergeMessages(older.messages, messages) : messages, [older, messages]);

    async function loadOlder() {
        if (before == null || active.current) return;
        const controller = new AbortController();
        active.current = controller;
        setLoading(true);
        setError('');
        try {
            const page = await api.history(conversation.id, before, controller.signal);
            if (!controller.signal.aborted) setOlder(value => ({
                messages: mergeMessages(value?.messages ?? [], page.messages),
                history_before: gapBefore !== undefined && value ? value.history_before : page.history_before,
            }));
        } catch (failure) {
            if (!controller.signal.aborted) setError((failure as Error).message);
        } finally {
            active.current = null;
            if (!controller.signal.aborted) setLoading(false);
        }
    }

    return (
        <aside className="transcript-panel" aria-label="Transcrição da conversa">
            <div className="transcript-heading">
                <div>
                    <span className="eyebrow">PALAVRAS QUE FICAM</span>
                    <h2>Nossa conversa</h2>
                </div>
                <button className="icon-button" onClick={onClose} aria-label="Fechar transcrição"><X size={20} /></button>
            </div>
            <div className="transcript-messages">
                {before != null && <button className="text-button" disabled={loading} onClick={loadOlder}>
                    {loading ? 'Carregando…' : 'Carregar mensagens anteriores'}
                </button>}
                {error && <p role="alert">{error}</p>}
                {transcript.length ? transcript.map(message => (
                    <TranscriptMessage key={message.id} message={message} name={conversation.snapshot.name}
                        language={conversation.language} content={message.id === pendingReplyId ? spoken : message.content}
                        disabled={disabled} play={play} />
                )) : <p>As mensagens aparecerão aqui quando a conversa começar.</p>}
            </div>
        </aside>
    );
}

