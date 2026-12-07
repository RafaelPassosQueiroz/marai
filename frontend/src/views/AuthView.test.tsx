// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import App from '../App';
import { api, ApiError } from '../services/api';

const user = { id: 'account', name: 'Amigo', email: 'amigo@example.com', email_verified: false };
const verifiedUser = { ...user, email_verified: true };
const code = '001234';
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    history.replaceState(null, '', '/marai/');
    vi.spyOn(api, 'config').mockResolvedValue({
        max_audio_seconds: 120, max_audio_bytes: 8_388_608,
        ai_configured: true,
    });
    vi.spyOn(api, 'me').mockRejectedValue(new ApiError('Entre na sua conta.', 401));
    vi.spyOn(api, 'conversations').mockResolvedValue([]);
    vi.spyOn(api, 'characters').mockResolvedValue([]);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
});

async function render() {
    await act(async () => root.render(<App />));
}

function button(label: string) {
    const match = Array.from(container.querySelectorAll('button')).find(
        (element) => element.textContent?.trim() === label,
    );
    expect(match, label).toBeDefined();
    return match!;
}

async function click(label: string) {
    await act(async () => button(label).click());
}

async function fill(selector: string, value: string) {
    const input = container.querySelector<HTMLInputElement>(selector)!;
    await act(async () => {
        const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setValue.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });
}

async function openRecovery() {
    await click('Já tenho conta');
    await click('Esqueci minha senha');
    await fill('input[type=email]', user.email);
    await click('Enviar código de recuperação');
}

it('explains personal AI availability without requesting Google access or credentials', async () => {
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected request'));
    await render();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Minha conta e configurações"]')!.click());
    const section = container.querySelector('main.settings-page section[aria-labelledby="personal-ai-heading"]');
    expect(section?.querySelector('h2')?.textContent).toBe('Minha Inteligência Artificial');
    expect(section?.textContent).toContain('indisponível');
    expect(section?.querySelector('input, button, a, form, iframe')).toBeNull();
    expect(network).not.toHaveBeenCalled();
});

it('gates the app after registration and preserves leading zeroes in the confirmation code', async () => {
    vi.spyOn(api, 'register').mockResolvedValue({ ...user, verification_email_sent: true });
    vi.spyOn(api, 'verifyEmail').mockResolvedValue(verifiedUser);
    await render();
    await fill('input[autocomplete=given-name]', user.name);
    await fill('input[type=email]', user.email);
    await fill('input[type=password]', 'senha-com-mais-dez');
    await click('Começar minha história');
    expect(api.register).toHaveBeenCalledWith(user.name, user.email, 'senha-com-mais-dez');
    expect(container.textContent).toContain('Verifique sua caixa de entrada');
    expect(api.characters).not.toHaveBeenCalled();
    expect(button('Reenviar em 60 s').disabled).toBe(true);
    expect(button('Confirmar e-mail').disabled).toBe(true);

    await fill('input[autocomplete=one-time-code]', code);
    expect(api.verifyEmail).not.toHaveBeenCalled();
    await click('Confirmar e-mail');
    expect(api.verifyEmail).toHaveBeenCalledWith(code);
    expect(location.hash).toBe('');
    expect(api.characters).toHaveBeenCalledTimes(1);
    expect(container.querySelector('.app-shell')).not.toBeNull();
});

it('lets a pending account request a code and reports failed verification on the same screen', async () => {
    vi.mocked(api.me).mockResolvedValue(user);
    vi.spyOn(api, 'resendVerification').mockResolvedValue({ sent: true });
    vi.spyOn(api, 'verifyEmail').mockRejectedValue(new ApiError('Código inválido ou expirado.', 400));
    await render();
    await click('Reenviar código de confirmação');
    expect(container.querySelector('[role=status]')?.textContent).toContain('Enviamos um novo código.');
    expect(button('Reenviar em 60 s').disabled).toBe(true);
    await fill('input[autocomplete=one-time-code]', code);
    await click('Confirmar e-mail');
    expect(container.querySelector('[role=alert]')?.textContent).toBe('Código inválido ou expirado.');
    expect(container.querySelector('.app-shell')).toBeNull();
});

it('shows a generic recovery receipt and offers resend after a minute', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(api, 'forgotPassword').mockResolvedValue({ ok: true });
    await render();
    await openRecovery();
    expect(api.forgotPassword).toHaveBeenCalledWith(user.email);
    expect(container.querySelector('[role=status]')?.textContent).toContain('Se houver uma conta');
    expect(container.querySelector('[role=alert]')).toBeNull();
    expect(button('Reenviar em 60 s').disabled).toBe(true);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    await click('Reenviar código de recuperação');
    expect(api.forgotPassword).toHaveBeenCalledTimes(2);
    expect(api.forgotPassword).toHaveBeenLastCalledWith(user.email);
});

it('validates matching passwords and returns to login after a code-based password reset', async () => {
    vi.spyOn(api, 'forgotPassword').mockResolvedValue({ ok: true });
    vi.spyOn(api, 'resetPassword').mockResolvedValue({ ok: true });
    await render();
    await openRecovery();
    expect(container.textContent).toContain('Defina sua nova senha');
    await fill('input[autocomplete=one-time-code]', code);
    await fill('label:nth-of-type(2) input[type=password]', 'nova-senha-123');
    await fill('label:nth-of-type(3) input[type=password]', 'senha-diferente-123');
    await click('Salvar nova senha');
    expect(api.resetPassword).not.toHaveBeenCalled();
    expect(container.querySelector('[role=alert]')?.textContent).toBe('As senhas precisam ser iguais.');
    await fill('label:nth-of-type(3) input[type=password]', 'nova-senha-123');
    await click('Salvar nova senha');
    expect(api.resetPassword).toHaveBeenCalledWith(user.email, code, 'nova-senha-123', 'nova-senha-123');
    expect(container.textContent).toContain('Senha atualizada. Entre com a nova senha.');
    expect(container.querySelector('.app-shell')).toBeNull();
});

it('connects a personal key from the home invitation without persisting or displaying it', async () => {
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    vi.mocked(api.config).mockResolvedValue({max_audio_seconds: 120, max_audio_bytes: 1000,
        ai_configured: true, personal_ai: true});
    const status = { enabled: true, gemini: true, speechify: true, connected: [] as string[],
        selected: {chat: 'shared', transcription: 'shared'}, shared_chat: true, shared_transcription: true, shared_voice: false };
    vi.spyOn(api, 'aiStatus').mockImplementation(async () => status);
    const connected = vi.spyOn(api, 'aiConnect').mockImplementation(async () => {
        status.connected = ['gemini'];
        status.selected.chat = 'gemini';
        return {ok:true};
    });
    await render();
    await click('Configurar minha IA');
    const card = container.querySelector<HTMLElement>('.ai-provider-card')!;
    await fill('#ai-key-gemini', 'simulated-private-value');
    await act(async () => card.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles:true, cancelable:true})));
    expect(connected).toHaveBeenCalledWith('gemini','simulated-private-value');
    expect(card.querySelector('input')).toBeNull();
    expect(container.textContent).toContain('Gemini pessoal');
    expect(container.textContent).not.toContain('simulated-private-value');
    expect(JSON.stringify(localStorage)).not.toContain('simulated-private-value');
    expect(JSON.stringify(sessionStorage)).not.toContain('simulated-private-value');
});

it('keeps the home AI notice visible after a previous dismissal and return from settings', async () => {
    localStorage.setItem('marai:ai-hint:' + verifiedUser.id, '1');
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    vi.mocked(api.config).mockResolvedValue({max_audio_seconds: 120, max_audio_bytes: 1000,
        ai_configured: true, personal_ai: true});
    vi.spyOn(api, 'aiStatus').mockResolvedValue({enabled: true, gemini: true, speechify: true, connected: [], shared_chat: true, shared_transcription: true, shared_voice: true});
    await render();
    expect(container.querySelector('.ai-invitation')?.textContent).not.toContain('Dispensar');
    await click('Configurar minha IA');
    expect(container.querySelector('main.settings-page')).not.toBeNull();
    expect(container.querySelector('[role=dialog]')).toBeNull();
    await click('Voltar');
    expect(container.querySelector('.ai-invitation')?.textContent).toContain('Configurar minha IA');
    localStorage.removeItem('marai:ai-hint:' + verifiedUser.id);
});


it('expands every provider independently and keeps key fields editable when connection is unavailable', async () => {
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    vi.mocked(api.config).mockResolvedValue({max_audio_seconds: 120, max_audio_bytes: 1000,
        ai_configured: true, personal_ai: true});
    vi.spyOn(api, 'aiStatus').mockResolvedValue({enabled: true, gemini: false, speechify: false, connected: [], shared_chat: true, shared_transcription: true, shared_voice: true});
    const connect = vi.spyOn(api, 'aiConnect').mockResolvedValue({ok: true});
    await render();
    await click('Configurar minha IA');
    const cards = Array.from(container.querySelectorAll<HTMLDetailsElement>('.ai-provider-card'));
    expect(cards).toHaveLength(4);
    for (const card of cards) {
        expect(card.open).toBe(false);
        await act(async () => card.querySelector('summary')!.click());
        expect(card.open).toBe(true);
        const input = card.querySelector<HTMLInputElement>('input');
        if (input) {
            expect(input.disabled).toBe(false);
            expect(input.readOnly).toBe(false);
            await fill('#' + input.id, 'simulated-pasted-value');
        }
        await act(async () => card.querySelector('summary')!.click());
        expect(card.open).toBe(false);
        await act(async () => card.querySelector('summary')!.click());
        if (input) expect(input.value).toBe('simulated-pasted-value');
    }
    const gemini = cards[0];
    await act(async () => gemini.querySelector('form')!.dispatchEvent(new Event('submit', {bubbles:true, cancelable:true})));
    expect(connect).toHaveBeenCalledWith('gemini', 'simulated-pasted-value');
    expect(gemini.querySelector<HTMLInputElement>('input')?.value).toBe('');
});

it('offers email authentication without Google sign-in or configuration controls', async () => {
    await render();
    expect(container.querySelector('input[type=email]')).not.toBeNull();
    expect(container.querySelector('input[type=password]')).not.toBeNull();
    expect(container.querySelector('.google')).toBeNull();
    expect(container.querySelector('a[href*="/auth/google"]')).toBeNull();
    expect(container.textContent).not.toContain('ou continue com');
    await click('Já tenho conta');
    expect(button('Entrar no Marai')).toBeDefined();
    expect(button('Esqueci minha senha')).toBeDefined();
    expect(container.textContent).not.toContain('Google');
});

it.each(['gemini', 'groq', 'speechify', 'openrouter'])('allows validating %s after paste and keeps the key on rejection', async provider => {
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    vi.mocked(api.config).mockResolvedValue({max_audio_seconds: 120, max_audio_bytes: 1000,
        ai_configured: true, personal_ai: true});
    vi.spyOn(api, 'aiStatus').mockResolvedValue({enabled: true, gemini: false, speechify: false, connected: [], shared_chat: true, shared_transcription: true, shared_voice: true});
    const connect = vi.spyOn(api, 'aiConnect').mockRejectedValue(new ApiError('A chave é inválida.', 422));
    await render();
    await click('Configurar minha IA');
    const input = container.querySelector<HTMLInputElement>('#ai-key-' + provider)!;
    const card = input.closest<HTMLDetailsElement>('.ai-provider-card')!;
    await act(async () => card.querySelector('summary')!.click());
    const submit = card.querySelector<HTMLButtonElement>('form button')!;
    expect(submit.disabled).toBe(true);
    await fill('#ai-key-' + provider, 'simulated-pasted-key');
    expect(submit.disabled).toBe(false);
    await act(async () => submit.click());
    expect(connect).toHaveBeenCalledWith(provider, 'simulated-pasted-key');
    expect(container.querySelector('.ai-feedback')?.textContent).toBe('A chave é inválida.');
    expect(input.value).toBe('simulated-pasted-key');
    expect(submit.disabled).toBe(false);
});

it.each(['gemini','groq','openrouter','speechify'])('shows connected %s controls and requires confirmation before disconnecting', async provider => {
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    vi.mocked(api.config).mockResolvedValue({max_audio_seconds:120,max_audio_bytes:1000,ai_configured:true,personal_ai:true});
    const status = {enabled:true,gemini:true,speechify:true,connected:[provider],
        shared_chat:true,shared_transcription:true,shared_voice:true};
    vi.spyOn(api,'aiStatus').mockImplementation(async()=>status);
    const check = vi.spyOn(api,'aiCheck').mockResolvedValue({ok:true});
    const remove = vi.spyOn(api,'aiRemove').mockImplementation(async()=>{status.connected=[];return {ok:true};});
    await render();
    expect(container.querySelector('[role=dialog]')).toBeNull();
    await act(async()=>container.querySelector<HTMLButtonElement>('[aria-label="Minha conta e configurações"]')!.click());
    const card = container.querySelector('#ai-heading-'+provider)!.closest<HTMLDetailsElement>('.ai-provider-card')!;
    await act(async()=>card.querySelector('summary')!.click());
    expect(card.querySelector('input,form,.ai-tutorial,.ai-external-link')).toBeNull();
    const verify = card.querySelector<HTMLButtonElement>('.button.primary')!;
    expect(verify.textContent).toContain('Verificar conexão com');
    await act(async()=>verify.click());
    expect(check).toHaveBeenCalledWith(provider);
    const disconnect = card.querySelector<HTMLButtonElement>('.button.secondary')!;
    await act(async()=>disconnect.click());
    expect(remove).not.toHaveBeenCalled();
    await click('Cancelar');
    expect(remove).not.toHaveBeenCalled();
    await act(async()=>disconnect.click());
    await click('Confirmar desconexão');
    expect(remove).toHaveBeenCalledWith(provider);
    expect(card.querySelector('input')).not.toBeNull();
    expect(card.querySelector('.button.primary')?.textContent).toContain('Validar e conectar');
});

it.each(['Agora não','Configurar minhas IAs'])('offers an optional entry invitation with action %s', async action => {
    vi.mocked(api.me).mockResolvedValue(verifiedUser);
    vi.mocked(api.config).mockResolvedValue({max_audio_seconds:120,max_audio_bytes:1000,ai_configured:true,personal_ai:true});
    vi.spyOn(api,'aiStatus').mockResolvedValue({enabled:true,gemini:true,speechify:true,connected:[],
        shared_chat:true,shared_transcription:true,shared_voice:true});
    await render();
    expect(container.querySelector('[role=dialog]')?.textContent).toContain('Converse por mais tempo');
    await click(action);
    expect(container.querySelector('[role=dialog]')).toBeNull();
    if(action==='Configurar minhas IAs') expect(container.querySelector('.settings-page')).not.toBeNull();
    else expect(container.querySelector('.ai-invitation')).not.toBeNull();
});
