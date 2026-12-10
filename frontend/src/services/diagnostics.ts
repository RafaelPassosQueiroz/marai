// Explicit, temporary tester opt-in. No storage, uploads, content or provider keys.
export type RecoveryReason = 'open' | 'outbox' | 'other-tab' | 'deferred' | 'poll' | 'focus' | 'online' | 'rebase' | 'conflict';
const reasons = new Set<RecoveryReason>(['open','outbox','other-tab','deferred','poll','focus','online','rebase','conflict']);
type Entry = { event: string; at_ms: number; route?: string; interaction?: string; reason?: RecoveryReason;
    duration_ms?: number; status?: number; server_id?: string; server_timing?: string; attempt?: number };
type RequestTrace = { started: number; route: string; interaction?: string; reason?: RecoveryReason; headers?: number };
let token = '', expires = 0;
const entries: Entry[] = [];
const responses = new Map<string, { ready: number; headers: number; spoken: boolean }>();
const identifier = (value?: string) => value && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value) ? value : undefined;

function enabled() {
    if (token && performance.now() < expires) return true;
    token = ''; return false;
}
function record(event: string, fields: Omit<Entry, 'event' | 'at_ms'> = {}) {
    if (!enabled()) return;
    entries.push({ event, at_ms: Math.round(performance.now()*100)/100, ...fields });
    while (entries.length > 200) entries.shift();
}
function route(path: string) {
    if (/^\/conversations\/[^/]+\/audio-turn/.test(path)) return 'audio-turn';
    if (/^\/conversations\/[^/]+\/turn/.test(path)) return 'turn';
    if (/^\/conversations\/[^/]+\/transcribe/.test(path)) return 'transcribe';
    if (/^\/conversations\/[^/]+\/messages\/[^/]+\/speech/.test(path)) return 'speech';
    if (/^\/conversations\/[^/?]+(?:\?|$)/.test(path)) return 'conversation';
    return 'api';
}
export function beginDiagnosticRequest(path: string, interaction?: string, reason?: RecoveryReason): RequestTrace | undefined {
    if (!enabled()) return;
    const trace = { started: performance.now(), route: route(path), interaction: identifier(interaction),
        reason: reason && reasons.has(reason) ? reason : undefined };
    record('request.start', { route: trace.route, interaction: trace.interaction, reason: trace.reason });
    return trace;
}
export function diagnosticHeaders(headers: Headers, trace?: RequestTrace) {
    if (!trace || !enabled()) return;
    // Browsers strip Authorization on cross-origin redirects.
    headers.set('Authorization', 'Marai-Diagnostics ' + token);
    if (trace.reason) headers.set('X-Marai-Recovery', trace.reason);
}
export function receivedDiagnosticHeaders(trace: RequestTrace | undefined, response: Response) {
    if (!trace || !enabled()) return;
    trace.headers = performance.now();
    const serverId = response.headers.get('X-Marai-Diagnostic-Id') ?? '';
    record('response.headers', { route: trace.route, interaction: trace.interaction, reason: trace.reason,
        status: response.status, duration_ms: trace.headers-trace.started,
        server_id: /^[a-f0-9]{32}$/.test(serverId) ? serverId : undefined,
        server_timing: /^[a-f0-9]{32}$/.test(serverId) ? (response.headers.get('Server-Timing') ?? '').slice(0,6144) : undefined });
}
export function receivedDiagnosticBody(trace: RequestTrace | undefined, ok: boolean) {
    if (!trace || !enabled()) return;
    const ready = performance.now();
    record('response.ready', { route: trace.route, interaction: trace.interaction, reason: trace.reason,
        duration_ms: ready-(trace.headers ?? trace.started) });
    if (ok && trace.interaction && ['turn','audio-turn'].includes(trace.route)) {
        responses.set(trace.interaction, { ready, headers: trace.headers ?? ready, spoken: false });
        while (responses.size > 30) responses.delete(responses.keys().next().value!);
    }
}
export function diagnosticRequestFailed(trace?: RequestTrace) {
    if (trace) record('request.failed', { route: trace.route, interaction: trace.interaction, reason: trace.reason,
        duration_ms: performance.now()-trace.started });
}
export function diagnosticRecovery(reason: RecoveryReason, deferred = false) {
    record(deferred ? 'recovery.deferred' : 'recovery.trigger', { reason });
}
export function diagnosticRetry(interaction: string | undefined, attempt: number, status: number) {
    record('request.retry', { interaction: identifier(interaction), attempt, status });
}
export function diagnosticAutoplay(interaction?: string) {
    record('speech.autoplay-blocked', { interaction: identifier(interaction) });
}
export function diagnosticSpeechStarted(interaction?: string) {
    if (!enabled() || !interaction) return;
    const response = responses.get(interaction);
    if (!response || response.spoken) return; // no fabricated interval on replays/outbox-only recovery
    response.spoken = true;
    const now = performance.now();
    record('response-to-speech', { interaction: identifier(interaction), duration_ms: now-response.ready });
    record('headers-to-speech', { interaction: identifier(interaction), duration_ms: now-response.headers });
    try { performance.measure('marai.diagnostic.response-to-speech', { start: response.ready, end: now,
        detail: { interaction: identifier(interaction) } }); } catch { /* diagnostics never interrupt playback */ }
    const measures = performance.getEntriesByName('marai.diagnostic.response-to-speech');
    if (measures.length > 30) performance.clearMeasures('marai.diagnostic.response-to-speech');
}
export const maraiDiagnostics = {
    enable(value?: string) {
        const local = ['localhost','127.0.0.1','[::1]'].includes(location.hostname);
        if (location.protocol !== 'https:' && !local) throw new Error('Use HTTPS para ativar o diagnóstico.');
        const input = value ?? window.prompt('Token temporário de diagnóstico do Marai') ?? '';
        if (!/^[A-Za-z0-9_-]{32,256}$/.test(input)) throw new Error('Token de diagnóstico inválido.');
        maraiDiagnostics.clear(); token=input; expires=performance.now()+15*60*1000;
    },
    disable() { token=''; expires=0; responses.clear(); },
    clear() { entries.length=0; responses.clear(); performance.clearMeasures('marai.diagnostic.response-to-speech'); },
    report() { return entries.map(entry => ({...entry})); },
};
declare global { interface Window { maraiDiagnostics: typeof maraiDiagnostics } }
if (typeof window !== 'undefined') window.maraiDiagnostics = maraiDiagnostics;
