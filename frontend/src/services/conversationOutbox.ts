import type { Conversation } from '../models/types';
import { api, ApiError } from './api';

export interface PendingTurn {
    key: string;
    owner: string;
    conversation: string;
    id: string;
    action: 'message' | 'start' | 'regenerate' | 'topic';
    text: string;
    version: number;
    created: number;
    audio?: Blob;
    result?: Conversation;
}

const DATABASE = 'marai-conversation-outbox-v1';
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('marai-conversations-v1');
const subscribers = new Set<(owner: string, conversation: string, source?: 'local' | 'broadcast') => void>();
channel?.addEventListener('message', event => {
    if (typeof event.data?.owner === 'string' && typeof event.data?.conversation === 'string')
        subscribers.forEach(fn => fn(event.data.owner, event.data.conversation, 'broadcast'));
});

function database(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        if (!globalThis.indexedDB) return reject(new Error('Este navegador não permite guardar envios pendentes.'));
        const request = indexedDB.open(DATABASE, 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore('turns', { keyPath: 'key' });
            request.result.createObjectStore('leases', { keyPath: 'key' });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(new Error('Não foi possível proteger o envio neste navegador. Libere espaço e tente novamente.'));
    });
}

async function transaction<T>(store: string, mode: IDBTransactionMode,
    operation: (store: IDBObjectStore, result: (value: T) => void) => void): Promise<T> {
    const db = await database();
    return new Promise((resolve, reject) => {
        const tx = db.transaction(store, mode);
        let value: T;
        tx.oncomplete = () => { db.close(); resolve(value); };
        tx.onerror = tx.onabort = () => { db.close(); reject(new Error('Não foi possível guardar o envio com segurança.')); };
        operation(tx.objectStore(store), result => { value = result; });
    });
}

export function watchConversation(fn: (owner: string, conversation: string, source?: 'local' | 'broadcast') => void) {
    subscribers.add(fn);
    return () => { subscribers.delete(fn); };
}

export async function pendingTurns(owner: string, conversation: string) {
    return transaction<PendingTurn[]>('turns', 'readonly', (store, result) => {
        const request = store.getAll(IDBKeyRange.bound(`${owner}:${conversation}:`, `${owner}:${conversation}:\uffff`));
        request.onsuccess = () => result((request.result as PendingTurn[]).sort((a, b) => a.created - b.created || a.id.localeCompare(b.id)));
    });
}

export async function putTurn(turn: PendingTurn) {
    await transaction<void>('turns', 'readwrite', store => {
        const request = store.get(turn.key);
        request.onsuccess = () => {
            // A stale tab cannot replace a completed receipt with an unsent entry.
            if (!request.result?.result || turn.result) store.put(turn);
        };
    });
    channel?.postMessage({ owner: turn.owner, conversation: turn.conversation });
    subscribers.forEach(fn => fn(turn.owner, turn.conversation, 'local'));
}

export function makeTurn(owner: string, conversation: string, id: string, action: PendingTurn['action'],
    text: string, version: number, audio?: Blob): PendingTurn {
    return { key: `${owner}:${conversation}:${id}`, owner, conversation, id, action, text, version, audio, created: Date.now() };
}

export async function acknowledgeTurns(owner: string, conversation: string, persistedVersion: number) {
    await transaction<void>('turns', 'readwrite', store => {
        const request = store.openCursor(IDBKeyRange.bound(`${owner}:${conversation}:`, `${owner}:${conversation}:\uffff`));
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) return;
            const item = cursor.value as PendingTurn;
            if (item.result && item.result.version <= persistedVersion) cursor.delete();
            cursor.continue();
        };
    });
}

export async function discardRejectedTurn(turn: PendingTurn) {
    await transaction<void>('turns', 'readwrite', store => {
        const request = store.get(turn.key);
        request.onsuccess = () => { if (request.result && !request.result.result) store.delete(turn.key); };
    });
}

export async function withConversationLock<T>(owner: string, conversation: string, fn: () => Promise<T>): Promise<T> {
    const key = `${owner}:${conversation}`;
    const busy = () => new ApiError('Esta conversa está sendo atualizada em outra aba. Tente novamente em instantes.', 409, false, 2);
    if (navigator.locks) return navigator.locks.request('marai:' + key, { ifAvailable: true }, lock => {
        if (!lock) throw busy();
        return fn();
    });
    const token = crypto.randomUUID();
    const claim = () => transaction<boolean>('leases', 'readwrite', (store, result) => {
        const request = store.get(key);
        request.onsuccess = () => {
            if (request.result && request.result.until > Date.now() && request.result.token !== token) return result(false);
            store.put({ key, token, until: Date.now() + 15000 }); result(true);
        };
    });
    if (!await claim()) throw busy();
    const timer = setInterval(() => { void claim().catch(() => false); }, 5000);
    try { return await fn(); }
    finally {
        clearInterval(timer);
        await transaction<void>('leases', 'readwrite', store => {
            const request = store.get(key);
            request.onsuccess = () => { if (request.result?.token === token) store.delete(key); };
        });
    }
}

export async function deliverTurn(turn: PendingTurn, signal: AbortSignal, timeout: number) {
    return withConversationLock(turn.owner, turn.conversation, async () => {
        // Another tab may have already received this result while we waited.
        const stored = (await pendingTurns(turn.owner, turn.conversation)).find(item => item.id === turn.id);
        if (stored?.result) return stored.result;
        const earlier = (await pendingTurns(turn.owner, turn.conversation)).find(item => !item.result && item.created < turn.created);
        if (earlier) throw new ApiError('Há um envio anterior aguardando recuperação. Tente novamente primeiro.', 409);
        const options = { signal, timeout, interaction: turn.id };
        let result: Conversation;
        let rebased: Conversation | undefined;
        try {
            result = turn.audio
                ? await api.audioTurn(turn.conversation, turn.audio, turn.version, turn.id, options)
                : await api.turn(turn.conversation, turn.action, turn.text, turn.version, turn.id, options);
        } catch (error) {
            if (!(error instanceof ApiError) || error.status !== 409 || error.retryAfter || turn.action !== 'message') throw error;
            // The server checks receipts BEFORE version conflicts. A completed
            // operation can never be regenerated by this rebase.
            const latest = await api.conversation(turn.conversation, { signal, diagnosticReason: 'rebase' });
            rebased = latest;
            turn.version = latest.version;
            await putTurn(turn);
            result = turn.audio
                ? await api.audioTurn(turn.conversation, turn.audio, turn.version, turn.id, options)
                : await api.turn(turn.conversation, turn.action, turn.text, turn.version, turn.id, options);
        }
        if (rebased && result.delta) {
            const messages = new Map(rebased.messages?.map(message => [message.id, message]));
            for (const message of result.messages ?? []) messages.set(message.id, message);
            const recent = [...messages.values()].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)).slice(-40);
            result = { ...result, delta: false, messages: recent,
                history_before: recent[0]?.sequence ? recent[0].sequence : null };
        }
        // PostgreSQL confirmation is independent of speech. Persist locally in
        // parallel; a crash before this write safely retries the same server receipt.
        void putTurn({ ...turn, audio: undefined, result }).catch(() => undefined);
        return result;
    });
}
