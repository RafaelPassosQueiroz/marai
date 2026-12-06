import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api, type AIStatus } from '../services/api';

const providers = ['gemini', 'groq', 'openrouter', 'speechify'] as const;
type Provider = typeof providers[number];
const names = { gemini: 'Gemini', groq: 'Groq', speechify: 'Speechify', openrouter: 'OpenRouter' };
const tutorials = {
    gemini: {url: 'https://aistudio.google.com/apikey', name: 'Google AI Studio', steps: [
        'Entre com sua conta Google elegível e leia os termos apresentados pelo Google.',
        'Abra API Keys. Para uma conta nova, o Google pode preparar um projeto e uma chave após você aceitar os termos.',
        'Se já possui um projeto, abra Dashboard, Projects e Import projects. Selecione seu projeto e confirme Import.',
        'Volte a API Keys. Para criar outra chave, toque em Create API key e selecione o projeto autorizado.',
        'Copie a chave na página do Google. Confira se seu projeto possui a cota e o modelo desejados.',
    ]},
    groq: {url: 'https://console.groq.com/keys', name: 'GroqCloud', steps: [
        'Entre ou crie sua conta e conclua as verificações apresentadas pela Groq.',
        'Na página API Keys, toque em Create API Key.',
        'Dê o nome Marai à chave e confirme a criação.',
        'Copie o valor exibido. Guarde-o em um lugar seguro, pois pode ser mostrado uma única vez.',
    ]},
    speechify: {url: 'https://platform.speechify.ai/api-keys', name: 'Speechify Console', steps: [
        'Entre ou crie uma conta da API de voz na Speechify.',
        'Abra API Keys no painel. Você pode copiar a chave padrão ou criar uma nova para o Marai.',
        'Copie o valor da chave enquanto estiver disponível.',
        'Confira no painel se a API oferece as vozes dos personagens no seu plano. A assinatura do aplicativo de leitura pode ter condições diferentes.',
    ]},
};
const descriptions = { gemini: 'Recomendado para conversação. Requer uma conta Google elegível para maiores de 18 anos.',
    groq: 'Conversação e transcrição de áudio.', speechify: 'Geração da voz dos personagens.',
    openrouter: 'Conecte sua conta pelo navegador, sem copiar uma chave. O Marai solicita apenas modelos gratuitos.' };

export function PersonalAI({ enabled, outcome }: { enabled: boolean; outcome: string | null }) {
    const [status, setStatus] = useState<AIStatus>();
    const [values, setValues] = useState<Partial<Record<Provider, string>>>({});
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState(outcome === 'connected' ? 'OpenRouter conectado.' : outcome ? 'A conexão não foi concluída.' : '');
    useEffect(() => {
        let mounted = true;
        const refresh = () => {
            if (!enabled || document.visibilityState === 'hidden') return;
            void api.aiStatus().then(next => { if (mounted) setStatus(next); })
                .catch(() => { if (mounted) setMessage('Não foi possível consultar as conexões.'); });
        };
        refresh();
        window.addEventListener('focus', refresh);
        document.addEventListener('visibilitychange', refresh);
        return () => {
            mounted = false;
            window.removeEventListener('focus', refresh);
            document.removeEventListener('visibilitychange', refresh);
        };
    }, [enabled]);
    async function connectOpenRouter() {
        const tab = window.open('about:blank', '_blank');
        if (!tab) {
            setMessage('Permita abrir uma nova aba no navegador e tente conectar novamente.');
            return;
        }
        tab.opener = null;
        tab.document.title = 'Conectar OpenRouter';
        tab.document.body.textContent = 'Preparando sua conexão com o OpenRouter…';
        await action(async () => {
            try {
                const { url } = await api.aiStart();
                if (new URL(url).origin !== 'https://openrouter.ai') throw new Error('Não foi possível abrir a autorização.');
                if (tab.closed) throw new Error('A aba de autorização foi fechada. Tente novamente.');
                tab.location.replace(url);
            } catch (error) {
                tab.close();
                throw error;
            }
        }, 'Conclua a autorização na nova aba. Ao voltar ao Marai, sua conexão será atualizada.');
    }
    async function action(fn: () => Promise<unknown>, success: string) {
        setBusy(true);
        try {
            await fn();
            setStatus(await api.aiStatus());
            setMessage(success);
        } catch (error) {
            setMessage((error as Error).message);
        } finally { setBusy(false); }
    }
    function serviceLabel(service: 'chat' | 'voice' | 'transcription') {
        const selected = status?.selected?.[service];
        if (selected === 'shared') return 'IA padrão do Marai';
        return selected && selected in names ? names[selected as Provider] + ' pessoal' : 'indisponível';
    }
    return <section id="my-ai" aria-labelledby="personal-ai-heading" className="personal-ai">
        <div className="ai-introduction">
            <h2 id="personal-ai-heading">Minha Inteligência Artificial</h2>
            <p>Escolha um serviço abaixo. Para Gemini, Groq e Speechify, abra o site, copie sua chave e volte para colar no campo indicado.</p>
            <p>A configuração é opcional. Você pode continuar usando os recursos disponíveis do Marai.</p>
        </div>
        {!enabled ? <p>A conexão pessoal está indisponível neste momento.</p> : <>
            {status && <dl className="ai-service-status">
                <div><dt>Conversação</dt><dd>{serviceLabel('chat')}</dd></div>
                <div><dt>Transcrição de áudio</dt><dd>{serviceLabel('transcription')}</dd></div>
                <div><dt>Voz dos personagens</dt><dd>{serviceLabel('voice')}</dd></div>
            </dl>}
            <p className="ai-privacy">Cada serviço recebe o conteúdo necessário para atender seu pedido. Cobranças de uma conta pessoal seguem o plano do titular.</p>
            <p className="ai-feedback" role="status" aria-live="polite">{busy ? 'Verificando sua conexão…' : message}</p>
            <div className="ai-provider-list">
            {providers.map(p => {
                const connected = status?.connected.includes(p);
                const available = p === 'gemini' ? status?.gemini : p === 'speechify' ? status?.speechify : true;
                return <details key={p} className="ai-provider-card" aria-labelledby={'ai-heading-' + p}>
                    <summary className="ai-provider-header">
                        <h3 id={'ai-heading-' + p}>{names[p]}</h3>
                        <span className="ai-connection-status">{status?.disabled?.includes(p) ? 'Reconecte sua conta' : connected ? 'Conectado' : 'Ainda não conectado'}</span>
                        <ChevronDown className="ai-provider-chevron" size={20} aria-hidden="true" />
                    </summary>
                    <div className="ai-provider-content">
                        <p>{descriptions[p]}</p>
                        {p === 'openrouter' ? <div className="ai-connect-steps">
                            <p>Toque no botão abaixo para entrar no OpenRouter e autorizar a conexão em outra aba. Depois, volte a esta aba do Marai. Sua conexão será atualizada automaticamente.</p>
                            <button className="button primary" disabled={busy || !status?.oauth} onClick={() => void connectOpenRouter()}>
                                {connected ? 'Reconectar OpenRouter em outra aba' : 'Conectar OpenRouter em outra aba'}
                            </button>
                        </div> : <div className="ai-connect-steps">
                            <div>
                                <h4>1. Obtenha sua chave no site do serviço</h4>
                                <p>A chave é um código de acesso da sua conta. Mantenha esta aba do Marai aberta enquanto copia o código.</p>
                                <a className="button secondary ai-external-link" href={tutorials[p].url} target="_blank" rel="noopener noreferrer">
                                    Abrir {tutorials[p].name} em outra aba
                                </a>
                                <details className="ai-tutorial">
                                    <summary>Ver o passo a passo para obter a chave do {names[p]}</summary>
                                    <ol>{tutorials[p].steps.map(step => <li key={step}>{step}</li>)}
                                        <li>No celular, use o seletor de abas do navegador para voltar ao Marai.</li>
                                    </ol>
                                </details>
                            </div>
                            <form onSubmit={e => {
                                e.preventDefault();
                                if (busy || !status || !available) return;
                                const value = values[p] || '';
                                setValues(v => ({...v, [p]: ''}));
                                void action(() => api.aiConnect(p, value), names[p] + ' conectado. Sua chave foi validada.');
                            }}>
                                <h4>2. Volte ao Marai e cole a chave aqui</h4>
                                <label htmlFor={'ai-key-' + p}>{connected ? 'Substituir chave de API do ' : 'Chave de API do '}{names[p]}</label>
                                <input id={'ai-key-' + p} type="password" autoComplete="off" spellCheck={false}
                                    required maxLength={1024} autoCapitalize="none" autoCorrect="off"
                                    placeholder={'Cole aqui a chave do ' + names[p]}
                                    value={values[p] || ''} onChange={e => setValues({...values, [p]: e.target.value})}
                                    aria-describedby={'ai-help-' + p} />
                                <p id={'ai-help-' + p}>A chave fica protegida e será usada somente pela sua conta.</p>
                                {!available && status && <p>A conexão com {names[p]} ainda está indisponível nesta instalação.</p>}
                                <button className="button primary" disabled={busy || !status || !available}>Validar e conectar {names[p]}</button>
                            </form>
                        </div>}
                        {p === 'gemini' && <p className="ai-provider-note">No Gemini gratuito, evite dados pessoais e confidenciais. O Google pode revisar o conteúdo para melhorar seus serviços.</p>}
                        {connected && <div className="ai-connection-actions">
                            <button className="button secondary" disabled={busy} onClick={() => void action(() => api.aiCheck(p), names[p] + ' verificado.')}>Verificar conexão com {names[p]}</button>
                            <button className="text-button" disabled={busy} onClick={() => void action(() => api.aiRemove(p), 'Credencial removida do Marai.')}>Desconectar {names[p]}</button>
                            <p>Para revogar a chave também no provedor, exclua-a no painel da sua conta.</p>
                        </div>}
                    </div>
                </details>;
            })}
            </div>
        </>}
    </section>;
}
