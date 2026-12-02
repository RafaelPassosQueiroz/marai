/// <reference types="vite/client" />

import type {
    Character,
    Config,
    Conversation,
    Language,
    Level,
    Scene,
    Speech,
    User,
} from '../models/types';
import type { TranslationLanguage, TranslationResult } from '../models/translation';

declare global {
    interface ImportMetaEnv {
        readonly VITE_API_BASE_URL?: string;
    }
}

const API_BASE_URL =
    import.meta.env.MODE === 'cloudflare'
        ? ''
        : (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/+$/, '');
export const googleLoginUrl = `${API_BASE_URL}/api/auth/google`;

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

async function request<T>(path: string, method = 'GET', data?: unknown): Promise<T> {
    const isForm = data instanceof FormData;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 240_000);
    try {
        const response = await fetch(`${API_BASE_URL}/api${path}`, {
            method,
            credentials: 'include',
            signal: controller.signal,
            headers: data && !isForm ? { 'Content-Type': 'application/json' } : undefined,
            body: data ? (isForm ? data : JSON.stringify(data)) : undefined,
        }).catch(() => {
            const message = controller.signal.aborted
                ? 'A solicitação demorou demais. Tente novamente.'
                : 'Não foi possível conectar. Confira se o Marai está em execução e tente novamente.';
            throw new ApiError(message, 0, true);
        });
        let payload: { detail?: unknown } | null = null;
        try {
            payload = await response.json();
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
            const retryAfter = response.status === 409 ? Number(response.headers.get('Retry-After')) : 0;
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
        clearTimeout(timer);
    }
}

export const api = {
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
        ),
    surprise: (language: Language) =>
        request<Pick<Character, 'name' | 'persona'>>('/characters/surprise', 'POST', { language }),
    conversations: () => request<Conversation[]>('/conversations'),
    conversation: (id: string) => request<Conversation>(`/conversations/${id}`),
    createConversation: (character_id: string, language: Language, level: Level, scene: Scene) =>
        request<Conversation>('/conversations', 'POST', { character_id, language, level, scene }),
    rename: (id: string, title: string) =>
        request<Conversation>(`/conversations/${id}`, 'PATCH', { title }),
    remove: (id: string) => request(`/conversations/${id}`, 'DELETE'),
    turn: (
        id: string,
        action: 'message' | 'start' | 'regenerate' | 'topic',
        text: string,
        expected_version: number,
        request_id: string,
    ) =>
        request<Conversation>(`/conversations/${id}/turn`, 'POST', {
            action,
            text,
            expected_version,
            request_id,
        }),
    transcribe: (id: string, audio: Blob) => {
        const form = new FormData();
        form.append('audio', audio, 'recording.webm');
        return request<{ text: string }>(`/conversations/${id}/transcribe`, 'POST', form);
    },
    speech: (conversation: string, message: string) =>
        request<Speech>(`/conversations/${conversation}/messages/${message}/speech`, 'POST'),
};
