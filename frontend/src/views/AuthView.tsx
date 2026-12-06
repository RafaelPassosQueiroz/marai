import { useState, type FormEvent } from 'react';
import {
    ArrowRight,
    Check,
    Globe2,
    Headphones,
    LoaderCircle,
    MessageCircle,
    ShieldCheck,
} from 'lucide-react';
import { api } from '../services/api';
import type { User } from '../models/types';
import { defaultCharacter } from '../models/catalog';
import { Avatar } from '../components/Avatar';
import { Scene } from '../components/Scene';
import { Logo } from '../components/Logo';
import {
    EmailVerificationForm,
    PasswordRecoveryForm,
    type VerificationDelivery,
} from './AuthEmailForms';

export function AuthView({
    user,
    onLogin,
    onLogout,
    onPasswordReset,
}: {
    user: User | null;
    onLogin: (user: User) => void;
    onLogout: () => Promise<void>;
    onPasswordReset: () => void;
}) {
    const [mode, setMode] = useState<'login' | 'register' | 'forgot'>('register');
    const [name, setName] = useState('');
    const [email, setEmail] = useState('');
    const [password, setPassword] = useState('');
    const [busy, setBusy] = useState(false);
    const [delivery, setDelivery] = useState<VerificationDelivery>('unknown');
    const [notice, setNotice] = useState('');
    const [error, setError] = useState('');
    const registering = mode === 'register';

    function changeMode(next: 'login' | 'register' | 'forgot') {
        setMode(next);
        setError('');
        setNotice('');
        setPassword('');
    }

    function backToLogin() {
        changeMode('login');
    }

    function passwordReset() {
        onPasswordReset();
        backToLogin();
        setNotice('Senha atualizada. Entre com a nova senha.');
    }

    async function submit(event: FormEvent) {
        event.preventDefault();
        setBusy(true);
        setError('');
        setNotice('');
        try {
            if (registering) {
                const account = await api.register(name.trim(), email.trim(), password);
                setDelivery(account.verification_email_sent ? 'sent' : 'failed');
                onLogin(account);
            } else {
                setDelivery('unknown');
                onLogin(await api.login(email.trim(), password));
            }
            setPassword('');
        } catch (error) {
            setError((error as Error).message);
        } finally {
            setBusy(false);
        }
    }
    return (
        <main className="auth-layout">
            <section className="auth-story">
                <Logo />
                <div className="auth-copy">
                    <span className="eyebrow">
                        <span className="little-dot" /> Um novo jeito de conversar
                    </span>
                    <h1>
                        Seu próximo
                        <br />
                        mundo começa
                        <br />
                        com um <em>oi.</em>
                    </h1>
                    <p>
                        Um amigo feito do seu jeito.
                        <br />
                        Sete idiomas. Infinitos assuntos.
                    </p>
                </div>
                <div className="auth-illustration">
                    <Scene scene="park" />
                    <div className="auth-hello">
                        Hey! Ready for
                        <br />a little adventure? <span>✦</span>
                    </div>
                    <Avatar appearance={defaultCharacter.appearance} />
                </div>
                <div className="auth-footnote">
                    <ShieldCheck size={16} /> Amizades fictícias. Conversas de verdade.
                </div>
            </section>
            <section className="auth-form-area">
                <div className="auth-top-note">
                    Um espaço para ser você <span>✳</span>
                </div>
                <div className="auth-form-wrap">
                    <div className="round-illustration">
                        <MessageCircle size={29} />
                    </div>
                    <span className="eyebrow">BEM-VINDO AO MARAI</span>
                    {!user && mode === 'forgot' ? (
                        <PasswordRecoveryForm
                            initialEmail={email}
                            onReset={passwordReset}
                            onBack={backToLogin}
                        />
                    ) : user ? (
                        <EmailVerificationForm
                            key={user.id}
                            user={user}
                            delivery={delivery}
                            onVerified={onLogin}
                            onLogout={async () => {
                                changeMode('login');
                                setDelivery('unknown');
                                await onLogout();
                            }}
                        />
                    ) : (
                        <>
                            <h2>
                                {registering
                                    ? 'Vamos abrir essa conversa?'
                                    : 'Que bom ter você de volta.'}
                            </h2>
                            <p>
                                {registering
                                    ? 'Crie sua conta e encontre sua voz em outro idioma.'
                                    : 'Seus amigos e suas histórias estão esperando.'}
                            </p>
                            <div className="auth-tabs" role="tablist" aria-label="Acesso">
                                    <button
                                        role="tab"
                                        aria-selected={mode === 'register'}
                                        className={mode === 'register' ? 'active' : ''}
                                        disabled={busy}
                                        onClick={() => changeMode('register')}
                                    >
                                        Criar conta
                                    </button>
                                    <button
                                        role="tab"
                                        aria-selected={mode === 'login'}
                                        className={mode === 'login' ? 'active' : ''}
                                        disabled={busy}
                                        onClick={() => changeMode('login')}
                                    >
                                        Já tenho conta
                                    </button>
                            </div>
                            <form onSubmit={submit}>
                                {registering && (
                                    <label>
                                        Como podemos chamar você?
                                        <input
                                            value={name}
                                            onChange={(e) => setName(e.target.value)}
                                            placeholder="Seu nome"
                                            autoComplete="given-name"
                                            maxLength={80}
                                            required
                                        />
                                    </label>
                                )}
                                <label>
                                    E-mail
                                    <input
                                        value={email}
                                        onChange={(e) => setEmail(e.target.value)}
                                        type="email"
                                        placeholder="voce@exemplo.com"
                                        autoComplete="email"
                                        maxLength={320}
                                        required
                                    />
                                </label>
                                <label>
                                    Senha
                                    <input
                                        value={password}
                                        onChange={(e) => setPassword(e.target.value)}
                                        type="password"
                                        placeholder="Pelo menos 10 caracteres"
                                        minLength={10}
                                        maxLength={128}
                                        autoComplete={
                                            registering ? 'new-password' : 'current-password'
                                        }
                                        required
                                    />
                                </label>
                                {!registering && (
                                    <button
                                        className="text-button auth-forgot"
                                        type="button"
                                        disabled={busy}
                                        onClick={() => changeMode('forgot')}
                                    >
                                        Esqueci minha senha
                                    </button>
                                )}
                                {notice && <p className="success" role="status">{notice}</p>}
                                {error && (
                                    <p className="error" role="alert">
                                        {error}
                                    </p>
                                )}
                                <button className="button primary full" disabled={busy}>
                                    {busy ? (
                                        <LoaderCircle className="spin" size={19} />
                                    ) : (
                                        <>
                                            {registering
                                                ? 'Começar minha história'
                                                : 'Entrar no Marai'}
                                            <ArrowRight size={19} />
                                        </>
                                    )}
                                </button>
                            </form>
                            <div className="auth-benefits">
                                <span>
                                    <Check size={14} /> Sem provas
                                </span>
                                <span>
                                    <Check size={14} /> Sem julgamentos
                                </span>
                                <span>
                                    <Check size={14} /> No seu ritmo
                                </span>
                            </div>
                        </>
                    )}
                </div>
                <div className="auth-bottom">
                    <Globe2 size={16} /> Um idioma conecta. Uma conversa aproxima.{' '}
                    <Headphones size={17} />
                </div>
            </section>
        </main>
    );
}
