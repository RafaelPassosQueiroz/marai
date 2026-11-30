import { afterEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';

afterEach(() => vi.unstubAllGlobals());

describe('errors from conversation requests', () => {
    it.each([500, 504])('keeps status %i when the server sends HTML', async (status) => {
        const fetch = vi.fn().mockResolvedValue(new Response('<html>Gateway timeout</html>', {
            status,
        }));
        vi.stubGlobal('fetch', fetch);

        await expect(api.speech('conversation', 'message')).rejects.toMatchObject({
            status,
            retryable: true,
        });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('preserves a definitive error from the audio provider', async () => {
        vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(
            { detail: 'Não foi possível transcrever o áudio.' },
            { status: 503 },
        )));

        await expect(api.transcribe('conversation', new Blob(['recording']))).rejects.toMatchObject({
            message: 'Não foi possível transcrever o áudio.',
            status: 503,
            retryable: false,
            retryAfter: 0,
        });
    });

    it('distinguishes an unfinished turn from a version conflict', async () => {
        const failure = { detail: 'A resposta ainda está sendo processada.' };
        const fetch = vi.fn()
            .mockResolvedValueOnce(Response.json(failure, {
                status: 409,
                headers: { 'Retry-After': '2' },
            }))
            .mockResolvedValueOnce(Response.json(failure, { status: 409 }));
        vi.stubGlobal('fetch', fetch);

        await expect(api.turn('conversation', 'message', 'Hello', 0, 'request-id'))
            .rejects.toMatchObject({ status: 409, retryAfter: 2 });
        await expect(api.turn('conversation', 'message', 'Hello', 0, 'request-id'))
            .rejects.toMatchObject({ status: 409, retryAfter: 0, retryable: false });
    });

    it('reports unreadable success bodies and transport failures as distinct recoverable errors', async () => {
        const fetch = vi.fn()
            .mockResolvedValueOnce(new Response('{'))
            .mockRejectedValueOnce(new TypeError('failed to fetch'));
        vi.stubGlobal('fetch', fetch);

        await expect(api.speech('conversation', 'message')).rejects.toMatchObject({
            message: 'A resposta do Marai chegou incompleta. Tente novamente.',
            status: 200,
            retryable: true,
        });
        await expect(api.speech('conversation', 'message')).rejects.toMatchObject({
            status: 0,
            retryable: true,
        });
    });
});
