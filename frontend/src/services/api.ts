/// <reference types="vite/client" />

import type {
    Character,
    Config,
    Conversation,
    Language,
    Level,
    MessagePage,
    Scene,
    Speech,
    SpeechStream,
    User,
} from '../models/types';
import type { TranslationLanguage, TranslationResult } from '../models/translation';
import { beginDiagnosticRequest, diagnosticHeaders, receivedDiagnosticHeaders, receivedDiagnosticBody,
    diagnosticRequestFailed, type RecoveryReason } from './diagnostics';

declare global {
    interface ImportMetaEnv {
        readonly VITE_API_BASE_URL?: string;
    }
}

const API_BASE_URL =
    import.meta.env.MODE === 'cloudflare'
        ? ''
        : (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');

export class ApiError extends Error {
    constructor(
        message: string,
        public status: number,
        public retryable = false,
        public retryAfter = 0,
    ) {
        super(message);
    }
}

interface RequestOptions {
    timeout?: number;
    signal?: AbortSignal;
    interaction?: string;
    stream?: boolean;
    diagnosticReason?: RecoveryReason;
}

async function request<T>(path: string, method = 'GET', data?: unknown, options: RequestOptions = {}): Promise<T> {
    const isForm = data instanceof FormData;
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (options.signal?.aborted) abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(abort, options.timeout ?? 60_000);
    const release = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', abort);
    };
    let streaming = false;
    const headers = new Headers();
    if (data && !isForm) headers.set('Content-Type', 'application/json');
    if (options.stream) headers.set('Accept', 'application/x-ndjson');
    if (options.interaction) headers.set('X-Marai-Interaction', options.interaction);
    const diagnostic = beginDiagnosticRequest(path, options.interaction, options.diagnosticReason);
    diagnosticHeaders(headers, diagnostic);
    try {
        const response = await fetch(`${API_BASE_URL}/api${path}`, {
            method,
            credentials: 'include',
            signal: controller.signal,
            headers,
            body: data ? (isForm ? data : JSON.stringify(data)) : undefined,
        }).catch(() => {
            diagnosticRequestFailed(diagnostic);
            const message = controller.signal.aborted
                ? 'A solicitação demorou demais. Tente novamente.'
                : 'Não foi possível conectar. Confira se o Marai está em execução e tente novamente.';
            throw new ApiError(message, 0, true);
        });
        receivedDiagnosticHeaders(diagnostic, response);
        if (response.ok && options.stream && response.body &&
                response.headers.get('Content-Type')?.includes('application/x-ndjson')) {
            streaming = true;
            return { stream: response.body, release } as T;
        }
        let payload: { detail?: unknown } | null = null;
        try {
            payload = await response.json();
            receivedDiagnosticBody(diagnostic, response.ok);
        } catch {
            if (response.ok) {
                throw new ApiError('A resposta do Marai chegou incompleta. Tente novamente.', response.status, true);
            }
        }
        if (!response.ok) {
            if (response.status === 401 && !path.startsWith('/auth/'))
                window.dispatchEvent(new Event('marai:unauthorized'));
            const detail = typeof payload?.detail === 'string' ? payload.detail : '';
            const retryable = !detail && [500, 502, 503, 504, 520, 521, 522, 523, 524].includes(response.status);
            const retryHeader = response.headers.get('Retry-After');
            const retryAfter = retryHeader && [409, 429, 503].includes(response.status)
                ? Number(retryHeader) || (Date.parse(retryHeader) - Date.now()) / 1000
                : 0;
            const fallback = response.status >= 500
                ? 'O servidor não conseguiu concluir a solicitação. Tente novamente.'
                : 'Confira os campos e tente novamente.';
            throw new ApiError(
                detail || fallback,
                response.status,
                retryable,
                Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : 0,
            );
        }
        return payload as T;
    } finally {
        if (!streaming) release();
    }
}

export interface AIStatus {
    enabled: boolean; gemini: boolean; selected?: Partial<Record<'chat' | 'voice' | 'transcription', string>>; speechify?: boolean; disabled?: string[]; connected: string[];
    shared_chat: boolean; shared_transcription: boolean; shared_voice: boolean;
}

export const api = {
    aiStatus: () => request<AIStatus>('/my-ai'),
    aiConnect: (provider: string, key: string) => request('/my-ai/'+provider, 'PUT', {key}),
    aiRemove: (provider: string) => request('/my-ai/'+provider, 'DELETE'),
    aiCheck: (provider: string) => request('/my-ai/'+provider+'/check', 'POST'),
    translate: (text: string, source: TranslationLanguage, target: TranslationLanguage) =>
        request<TranslationResult>('/translate', 'POST', { text, source, target }),
    config: () => request<Config>('/config'),
    me: () => request<User>('/auth/me'),
    login: (email: string, password: string) =>
        request<User>('/auth/login', 'POST', { email, password }),
    register: (name: string, email: string, password: string) =>
        request<User & { verification_email_sent: boolean }>('/auth/register', 'POST', {
            name, email, password,
        }),
    resendVerification: () => request<{ sent: boolean }>('/auth/resend-verification', 'POST'),
    verifyEmail: (code: string) => request<User>('/auth/verify-email', 'POST', { code }),
    forgotPassword: (email: string) => request('/auth/forgot-password', 'POST', { email }),
    resetPassword: (email: string, code: string, password: string, password_confirmation: string) =>
        request('/auth/reset-password', 'POST', { email, code, password, password_confirmation }),
    logout: () => request('/auth/logout', 'POST'),
    characters: () => request<Character[]>('/characters'),
    saveCharacter: (character: Character) =>
        request<Character>(
            character.id ? `/characters/${character.id}` : '/characters',
            character.id ? 'PUT' : 'POST',
            character,
            { timeout: 180_000 },
        ),
    surprise: (language: Language, voice?: Character['voice']) =>
        request<Pick<Character, 'name' | 'persona'>>('/characters/surprise', 'POST', { language, voice }, { timeout: 120_000 }),
    conversations: () => request<Conversation[]>('/conversations'),
    conversation: (id: string, options?: RequestOptions) => request<Conversation>(`/conversations/${id}?limit=40`, 'GET', undefined,
        { diagnosticReason: 'open', ...options }),
    history: (id: string, before: number, signal?: AbortSignal) =>
        request<MessagePage>(`/conversations/${id}/messages?before=${before}`, 'GET', undefined, { signal }),
    createConversation: (character_id: string, language: Language, level: Level, scene: Scene) =>
        request<Conversation>('/conversations', 'POST', { character_id, language, level, scene }),
    rename: (id: string, title: string) =>
        request<Conversation>(`/conversations/${id}?limit=40`, 'PATCH', { title }),
    remove: (id: string) => request(`/conversations/${id}`, 'DELETE'),
    turn: (
        id: string,
        action: 'message' | 'start' | 'regenerate' | 'topic',
        text: string,
        expected_version: number,
        request_id: string,
        options?: RequestOptions,
    ) =>
        request<Conversation>(`/conversations/${id}/turn?incremental=true`, 'POST', {
            action,
            text,
            expected_version,
            request_id,
        }, options),
    transcribe: (id: string, audio: Blob, options?: RequestOptions) => {
        const form = new FormData();
        form.append('audio', audio, 'recording.webm');
        return request<{ text: string }>(`/conversations/${id}/transcribe`, 'POST', form, options);
    },
    audioTurn: (id: string, audio: Blob, expected_version: number, request_id: string, options?: RequestOptions) => {
        const form = new FormData();
        form.append('audio', audio, 'recording');
        form.append('expected_version', String(expected_version));
        form.append('request_id', request_id);
        return request<Conversation>(`/conversations/${id}/audio-turn`, 'POST', form, options);
    },
    speech: (conversation: string, message: string, revision?: number, options?: RequestOptions) =>
        request<Speech | SpeechStream>(`/conversations/${conversation}/messages/${message}/speech${revision === undefined ? '' : `?revision=${revision}`}`,
            'POST', undefined, { stream: true, timeout: 75_000, ...options }),
    authorizeBrowserSpeech: (conversation: string, message: string, revision: number, options?: RequestOptions) =>
        request<{ text: string; language: Language; level: Level; revision: number }>(
            `/conversations/${conversation}/messages/${message}/speech?browser=true&revision=${revision}`,
            'POST', undefined, options),
};
