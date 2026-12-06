import { useEffect, useState } from 'react';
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
        if (enabled) api.aiStatus().then(s => mounted && setStatus(s)).catch(() => mounted && setMessage('Não foi possível consultar as conexões.'));
        return () => { mounted = false; };
    }, [enabled]);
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
        <h3 id="personal-ai-heading">Minha Inteligência Artificial</h3>
        {!enabled ? <p>A conexão pessoal está indisponível neste momento.</p> : <>
            {status && <p>Conversa: {serviceLabel('chat')}. Transcrição: {serviceLabel('transcription')}. Voz: {serviceLabel('voice')}.</p>}
            <p>Você pode usar seus próprios recursos ou continuar com a IA padrão. Cada serviço recebe o conteúdo necessário para atender seu pedido. Cobranças de uma conta pessoal seguem o plano do titular.</p>
            {providers.map(p => <details key={p}>
                <summary>{names[p]}{status?.disabled?.includes(p) ? ' · reconecte sua conta' : status?.connected.includes(p) ? ' · conectada' : ''}</summary>
                <p>{descriptions[p]}</p>
                {p === 'gemini' && <p>No Gemini gratuito, evite dados pessoais e confidenciais. O Google pode revisar o conteúdo para melhorar seus serviços.</p>}
                {p !== 'openrouter' && <details><summary>Como obter minha chave</summary>
                    <ol><li>Abra <a href={tutorials[p].url} target="_blank" rel="noreferrer">{tutorials[p].name}</a> em outra aba.</li>
                    {tutorials[p].steps.map(step => <li key={step}>{step}</li>)}
                    <li>Mantenha esta aba do Marai aberta. No celular, use o seletor de abas do navegador para voltar.</li>
                    <li>Cole a chave no campo protegido deste provedor e toque em Validar e conectar.</li>
                    <li>Aguarde a confirmação. Se a cota estiver esgotada, tente a verificação após a renovação.</li></ol></details>}
                {p === 'openrouter' ? <button className="button secondary" disabled={busy || !status?.oauth}
                    onClick={() => void action(async () => { const {url} = await api.aiStart(); window.location.assign(url); }, '')}>
                    {status?.connected.includes(p) ? 'Reconectar' : 'Conectar minha conta'}</button>
                 : ((p === 'gemini' && !status?.gemini) || (p === 'speechify' && !status?.speechify)) ? <p>Conexão indisponível para esta instalação.</p>
                 : <form onSubmit={e => { e.preventDefault(); const value = values[p] || ''; setValues(v => ({...v, [p]: ''}));
                    void action(() => api.aiConnect(p, value), 'Conexão validada.'); }}>
                    <label>{status?.connected.includes(p) ? 'Substituir chave' : 'Chave pessoal'}<input type="password" autoComplete="off"
                    spellCheck={false} required maxLength={1024} value={values[p] || ''} onChange={e => setValues({...values,[p]:e.target.value})}/></label>
                    <button className="button secondary" disabled={busy || !status}>Validar e conectar</button></form>}
                {status?.connected.includes(p) && <>
                    <button className="button secondary" disabled={busy} onClick={() => void action(() => api.aiCheck(p),'Conexão verificada.')}>Verificar conexão</button>
                    <button className="button secondary" disabled={busy} onClick={() => void action(() => api.aiRemove(p),'Credencial removida do Marai.')}>Desconectar</button>
                    <p>Para revogar a chave também no provedor, exclua-a no painel da sua conta.</p></>}
            </details>)}
            <p role="status">{busy ? 'Verificando…' : message}</p>
        </>}
    </section>;
}
