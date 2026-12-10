// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { api } from './api';
import { maraiDiagnostics, diagnosticSpeechStarted, diagnosticAutoplay } from './diagnostics';

const token='local-test-diagnostics-token-'+'a'.repeat(32);
const interaction='c876455e-6a0a-4c6e-9ef0-9fbf80c5062c';
afterEach(()=>{ maraiDiagnostics.disable();maraiDiagnostics.clear();vi.unstubAllGlobals();vi.useRealTimers(); });

it('does not send diagnostic authorization or collect data by default',async()=>{
    const fetch=vi.fn().mockResolvedValue(Response.json({messages:[]}));vi.stubGlobal('fetch',fetch);
    await api.conversation('private-conversation');
    const headers=fetch.mock.calls[0][1].headers as Headers;
    expect(headers.has('Authorization')).toBe(false);
    expect(headers.has('X-Marai-Recovery')).toBe(false);
    expect(maraiDiagnostics.report()).toEqual([]);
});

it('records response-to-speech after real start notifications, once per reply, without recording content or credentials',async()=>{
    maraiDiagnostics.enable(token);
    const fetch=vi.fn().mockResolvedValue(Response.json({messages:[{content:'private answer'}]}, {headers:{
        'X-Marai-Diagnostic-Id':'a'.repeat(32),'Server-Timing':'backend.total;dur=15'}}));
    vi.stubGlobal('fetch',fetch);
    await api.audioTurn('private-conversation',new Blob(['private audio']),0,interaction,{interaction});
    const headers=fetch.mock.calls[0][1].headers as Headers;
    expect(headers.get('Authorization')).toBe('Marai-Diagnostics '+token);
    expect(fetch).toHaveBeenCalledTimes(1);
    diagnosticAutoplay(interaction);
    diagnosticSpeechStarted(interaction);diagnosticSpeechStarted(interaction);
    const report=maraiDiagnostics.report();
    expect(report.filter(e=>e.event==='response-to-speech')).toHaveLength(1);
    expect(report.find(e=>e.event==='response-to-speech')?.duration_ms).toBeGreaterThanOrEqual(0);
    expect(report.find(e=>e.event==='response.headers')?.server_timing).toContain('backend.total');
    for(const value of [token,'private answer','private audio','private-conversation']) expect(JSON.stringify(report)).not.toContain(value);
});

it('labels each recovery GET without deduplicating requests or changing their results',async()=>{
    maraiDiagnostics.enable(token);
    const fetch=vi.fn().mockImplementation(()=>Promise.resolve(Response.json({version:1})));vi.stubGlobal('fetch',fetch);
    for(const diagnosticReason of ['outbox','deferred','poll','focus','other-tab','rebase'] as const)
        await api.conversation('private-id',{diagnosticReason});
    expect(fetch).toHaveBeenCalledTimes(6);
    expect(maraiDiagnostics.report().filter(e=>e.event==='request.start').map(e=>e.reason))
        .toEqual(['outbox','deferred','poll','focus','other-tab','rebase']);
    expect(fetch.mock.calls.map(call=>(call[1].headers as Headers).get('X-Marai-Recovery')))
        .toEqual(['outbox','deferred','poll','focus','other-tab','rebase']);
});

it('expires opt-in, bounds the local report and never writes browser storage',async()=>{
    vi.useFakeTimers();
    const local=vi.spyOn(Storage.prototype,'setItem');
    maraiDiagnostics.enable(token);
    vi.stubGlobal('fetch',vi.fn().mockImplementation(()=>Promise.resolve(Response.json({}))));
    for(let i=0;i<75;i++) await api.conversation('private-id');
    expect(maraiDiagnostics.report().length).toBeLessThanOrEqual(200);
    expect(local).not.toHaveBeenCalled();local.mockRestore();
    await vi.advanceTimersByTimeAsync(15*60*1000+1);
    await api.conversation('private-id');
    const fetch=vi.mocked(globalThis.fetch);
    expect((fetch.mock.lastCall![1]!.headers as Headers).has('Authorization')).toBe(false);
});
