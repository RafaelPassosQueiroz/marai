import { useEffect, useState, type FormEvent } from 'react';
import type { User } from '../models/types';
import { api } from '../services/api';

export type VerificationDelivery = 'unknown' | 'sent' | 'failed';

const RESEND_SECONDS = 60;

function useResendCooldown(initiallySent = false) {
    const [seconds, setSeconds] = useState(initiallySent ? RESEND_SECONDS : 0);
    const [until, setUntil] = useState(() =>
        initiallySent ? Date.now() + RESEND_SECONDS * 1000 : 0,
    );

    useEffect(() => {
        if (!until) return;
        const timer = window.setInterval(() => {
            const remaining = Math.max(0, Math.ceil((until - Date.now()) / 1000));
            setSeconds(remaining);
            if (!remaining) setUntil(0);
        }, 1000);
        return () => window.clearInterval(timer);
    }, [until]);

    function start() {
        setSeconds(RESEND_SECONDS);
        setUntil(Date.now() + RESEND_SECONDS * 1000);
    }

    return { seconds, start };
}

function CodeField({ code, onChange }: { code: string; onChange: (value: string) => void }) {
    return (
        <label>
            Código de seis dígitos
            <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="[0-9]{6}"
                maxLength={6}
                placeholder="000000"
                value={code}
                onChange={(event) => onChange(event.target.value.replace(/[^0-9]/g, '').slice(0, 6))}
                required
            />
        </label>
    );
}

export function EmailVerificationForm({
    user,
    delivery,
    onVerified,
    onLogout,
}: {
    user: User;
    delivery: VerificationDelivery;
    onVerified: (user: User) => void;
    onLogout: () => Promise<void>;
}) {
    const [code, setCode] = useState('');
    const [busy, setBusy] = useState(false);
    const [notice, setNotice] = useState('');
    const [error, setError] = useState(
        delivery === 'failed'
            ? 'Não foi possível enviar o código de confirmação. Solicite outro abaixo.'
            : '',
    );
    const cooldown = useResendCooldown(delivery === 'sent');

    async function run(action: () => Promise<void>) {
        setBusy(true);
        setError('');
        setNotice('');
        try {
            await action();
        } catch (error) {
            setError((error as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function confirm(event: FormEvent) {
        event.preventDefault();
        await run(async () => onVerified(await api.verifyEmail(code)));
    }

    async function resend() {
        cooldown.start();
        await run(async () => {
            const { sent } = await api.resendVerification();
            if (sent) {
                setCode('');
                setNotice('Enviamos um novo código. Confira também a pasta de spam.');
            } else {
                onVerified(await api.me());
            }
        });
    }

    return (
        <>
            <h2>Verifique sua caixa de entrada</h2>
            <p>
                Digite o código enviado para <strong>{user.email}</strong>. Ele vale por 10 minutos.
                Se ainda não recebeu, solicite um código abaixo.
            </p>
            <form className="auth-email-form" onSubmit={confirm} aria-busy={busy}>
                <CodeField code={code} onChange={setCode} />
                {error && <p className="error" role="alert">{error}</p>}
                {notice && <p className="info" role="status">{notice}</p>}
                <button className="button primary full" disabled={busy || code.length !== 6}>
                    Confirmar e-mail
                </button>
                <button
                    type="button"
                    className="button secondary full"
                    disabled={busy || cooldown.seconds > 0}
                    onClick={resend}
                >
                    {cooldown.seconds ? `Reenviar em ${cooldown.seconds} s` : 'Reenviar código de confirmação'}
                </button>
                <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => run(onLogout)}
                >
                    Sair da conta
                </button>
            </form>
        </>
    );
}

export function PasswordRecoveryForm({
    initialEmail,
    onReset,
    onBack,
}: {
    initialEmail: string;
    onReset: () => void;
    onBack: () => void;
}) {
    const [email, setEmail] = useState(initialEmail);
    const [sentTo, setSentTo] = useState('');
    const [code, setCode] = useState('');
    const [password, setPassword] = useState('');
    const [confirmation, setConfirmation] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const cooldown = useResendCooldown();

    async function requestCode() {
        setError('');
        setBusy(true);
        const recipient = sentTo || email.trim();
        cooldown.start();
        try {
            await api.forgotPassword(recipient);
            setSentTo(recipient);
            setCode('');
        } catch (error) {
            setError((error as Error).message);
        } finally {
            setBusy(false);
        }
    }

    async function submit(event: FormEvent) {
        event.preventDefault();
        if (!sentTo) {
            await requestCode();
            return;
        }
        setError('');
        if (password !== confirmation) {
            setError('As senhas precisam ser iguais.');
            return;
        }
        setBusy(true);
        try {
            await api.resetPassword(sentTo, code, password, confirmation);
            onReset();
        } catch (error) {
            setError((error as Error).message);
        } finally {
            setBusy(false);
        }
    }

    function changeEmail() {
        setSentTo('');
        setCode('');
        setPassword('');
        setConfirmation('');
        setError('');
    }

    return (
        <>
            <h2>{sentTo ? 'Defina sua nova senha' : 'Recupere sua senha'}</h2>
            <p>
                {sentTo
                    ? 'Digite o código recebido e escolha uma nova senha.'
                    : 'Informe o e-mail usado para acessar o Marai.'}
            </p>
            <form className="auth-email-form" onSubmit={submit} aria-busy={busy}>
                {sentTo ? (
                    <>
                        <p className="info" role="status">
                            Se houver uma conta com senha para <strong>{sentTo}</strong>, o código
                            chegará por e-mail. Ele vale por 10 minutos. Confira a pasta de spam.
                        </p>
                        <CodeField code={code} onChange={setCode} />
                        <label>
                            Nova senha
                            <input
                                type="password"
                                autoComplete="new-password"
                                value={password}
                                onChange={(event) => setPassword(event.target.value)}
                                minLength={10}
                                maxLength={128}
                                required
                            />
                        </label>
                        <label>
                            Confirmar nova senha
                            <input
                                type="password"
                                autoComplete="new-password"
                                value={confirmation}
                                onChange={(event) => setConfirmation(event.target.value)}
                                minLength={10}
                                maxLength={128}
                                required
                            />
                        </label>
                    </>
                ) : (
                    <label>
                        E-mail
                        <input
                            type="email"
                            autoComplete="email"
                            value={email}
                            onChange={(event) => setEmail(event.target.value)}
                            maxLength={320}
                            required
                        />
                    </label>
                )}
                {error && <p className="error" role="alert">{error}</p>}
                <button className="button primary full" disabled={busy || (Boolean(sentTo) && code.length !== 6)}>
                    {busy ? 'Aguarde…' : sentTo ? 'Salvar nova senha' : 'Enviar código de recuperação'}
                </button>
                {sentTo && (
                    <>
                        <button
                            type="button"
                            className="button secondary full"
                            disabled={busy || cooldown.seconds > 0}
                            onClick={requestCode}
                        >
                            {cooldown.seconds ? `Reenviar em ${cooldown.seconds} s` : 'Reenviar código de recuperação'}
                        </button>
                        <button type="button" className="text-button" disabled={busy} onClick={changeEmail}>
                            Usar outro e-mail
                        </button>
                    </>
                )}
                <button type="button" className="text-button" disabled={busy} onClick={onBack}>
                    Voltar para entrar
                </button>
            </form>
        </>
    );
}
