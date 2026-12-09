import {
    ArrowRight,
    ArrowUpRight,
    Clock3,
    Copy,
    Globe2,
    Instagram,
    MessageCircle,
    PiggyBank,
    Plus,
    Sparkles,
} from 'lucide-react';
import { useState } from 'react';
import type { Character, Conversation, User } from '../models/types';
import { defaultCharacter, languages } from '../models/catalog';
import { Scene } from '../components/Scene';
import { Avatar } from '../components/Avatar';
import { Modal } from '../components/Modal';

const PIX_KEY = 'rafaelpassosdequeiroz@gmail.com';
const INSTAGRAM_URL = 'https://www.instagram.com/rafael.queirozxz/';

function SuggestionsModal({ onClose }: { onClose: () => void }) {
    return (
        <Modal title="Sua ideia faz a diferença" onClose={onClose}>
            <p>
                Tem uma sugestão de melhoria para o Marai? Quero ouvir você!
                Compartilhe sua ideia comigo pelo Instagram e ajude a deixar esse cantinho
                cada vez melhor.
            </p>
            <div className="suggestions-contact">
                <span className="home-community-icon" aria-hidden="true"><Instagram size={25} /></span>
                <div><strong>@rafael.queirozxz</strong><span>Vamos construir o Marai juntos.</span></div>
            </div>
            <div>
                <a className="button primary full" href={INSTAGRAM_URL} target="_blank" rel="noopener noreferrer">
                    Enviar sugestão no Instagram <ArrowUpRight size={17} aria-hidden="true" />
                </a>
                <p className="suggestions-link-note">O Instagram será aberto em outra aba.</p>
            </div>
        </Modal>
    );
}

function ContributionModal({ onClose }: { onClose: () => void }) {
    const [feedback, setFeedback] = useState('');

    async function copyPixKey() {
        try {
            await navigator.clipboard.writeText(PIX_KEY);
            setFeedback('Chave Pix copiada!');
        } catch {
            setFeedback('Não consegui copiar. Selecione a chave Pix para copiar manualmente.');
        }
    }

    return (
        <Modal title="Apoie o Marai" onClose={onClose}>
            <p className="contribution-message">
                O Marai nasceu para tornar o aprendizado de idiomas mais leve, acessível e natural.
                Se você gosta do projeto e deseja contribuir para que ele continue crescendo e
                permanecendo gratuito, qualquer ajuda será muito bem-vinda!
            </p>
            <label className="contribution-key">
                Chave Pix
                <input type="text" value={PIX_KEY} readOnly />
            </label>
            <div>
                <button type="button" className="button primary full" onClick={copyPixKey}>
                    <Copy size={16} aria-hidden="true" /> Copiar chave Pix
                </button>
                <p className="contribution-feedback" role="status">{feedback}</p>
            </div>
        </Modal>
    );
}

export function HomeView({
    user,
    configureAI,
    conversations,
    onNew,
    onOpen,
}: {
    user: User;
    configureAI?: () => void;
    conversations: Conversation[];
    characters: Character[];
    onNew: (character?: Character) => void;
    onOpen: (id: string) => void;
}) {
    const [homeDialog, setHomeDialog] = useState<'suggestions' | 'contribution' | null>(null);
    const latest = conversations[0];
    return (
        <main className="home-page">
            <header className="page-header">
                <div>
                    <span className="eyebrow">SEU CANTINHO NO MUNDO</span>
                    <h1>
                        Olá, {user.name.split(' ')[0]} <span className="greeting-star">✳</span>
                    </h1>
                    <p>Que tal uma boa conversa hoje?</p>
                </div>
                <div className="home-header-actions">
                    <div className="today-pill">
                        <span className="little-dot" /> No seu ritmo. Do seu jeito.
                    </div>
                    <button
                        type="button"
                        className="icon-button contribution-trigger"
                        aria-label="Cofrinho"
                        aria-haspopup="dialog"
                        onClick={() => setHomeDialog('contribution')}
                    >
                        <PiggyBank size={32} strokeWidth={1.8} aria-hidden="true" />
                        <span className="contribution-tooltip" aria-hidden="true">Cofrinho</span>
                    </button>
                </div>
            </header>
            {configureAI && <aside className="settings-info ai-invitation">
                <div><strong>Converse por mais tempo</strong><p>Conecte sua IA pessoal para usar também os recursos da sua conta.</p></div>
                <button className="button secondary" onClick={configureAI}>Configurar minha IA</button>
            </aside>}
            <section className="home-hero">
                <div className="hero-copy">
                    <span className="pill">
                        <Sparkles size={14} /> MENOS PRESSÃO, MAIS CONEXÃO
                    </span>
                    <h2>
                        Todo assunto é<br />
                        um novo <em>começo.</em>
                    </h2>
                    <p>
                        Crie seu amigo, escolha um lugar especial
                        <br className="desktop-break" /> e deixe a conversa levar você mais longe.
                    </p>
                    <button className="button dark" onClick={() => onNew()}>
                        Criar meu amigo <ArrowRight size={18} />
                    </button>
                    <span className="hero-caption">Só precisa trazer a curiosidade.</span>
                </div>
                <div className="hero-world">
                    <Scene scene="park" />
                    <div className="hero-bubble">
                        So, what’s on
                        <br />
                        your mind today? <span>✦</span>
                    </div>
                    <Avatar appearance={defaultCharacter.appearance} />
                    <div className="world-label">
                        <span className="little-dot" /> Um mundo de possibilidades
                    </div>
                </div>
                <div className="hero-star">✳</div>
            </section>
            <div className="section-heading">
                <div>
                    <span className="eyebrow">DO SEU JEITO</span>
                    <h2>Suas conversas</h2>
                </div>
                <button className="text-button" onClick={() => onNew()}>
                    Nova conversa <Plus size={17} />
                </button>
            </div>
            {latest ? (
                <div className="conversation-cards">
                    {conversations.slice(0, 3).map((c) => (
                        <button
                            className="conversation-card"
                            key={c.id}
                            onClick={() => onOpen(c.id)}
                        >
                            <div className={`friend-portrait portrait-${c.scene}`}>
                                <Avatar appearance={c.snapshot.appearance} name={c.snapshot.name} />
                            </div>
                            <div>
                                <span className="mini-label">
                                    {languages.find((l) => l.value === c.language)?.label}{' '}
                                    <span>·</span> {c.level}
                                </span>
                                <h3>{c.snapshot.name}</h3>
                                <p>{c.title}</p>
                                <span className="card-time">
                                    <Clock3 size={12} />{' '}
                                    {new Date(c.updated_at).toLocaleDateString('pt-BR')}
                                </span>
                            </div>
                            <ArrowUpRight size={18} />
                        </button>
                    ))}
                </div>
            ) : (
                <div className="empty-conversations">
                    <div className="empty-icon">
                        <MessageCircle size={27} />
                    </div>
                    <div>
                        <h3>Uma boa história começa com um oi.</h3>
                        <p>
                            Sua primeira conversa vai aparecer aqui. Depois, é só voltar e
                            continuar.
                        </p>
                    </div>
                    <button className="button secondary" onClick={() => onNew()}>
                        Vamos conversar <ArrowRight size={17} />
                    </button>
                </div>
            )}
            <section className="languages-section">
                <div>
                    <Globe2 size={19} />
                    <span>
                        Sete idiomas. <strong>Seu mundo, um pouco maior.</strong>
                    </span>
                </div>
                <div className="language-stamps">
                    {languages.map((l) => (
                        <span key={l.value} title={l.native}>
                            <b>{l.code}</b>
                            {l.label}
                        </span>
                    ))}
                </div>
            </section>
            <section className="home-community" aria-label="Ideias e apoio ao Marai">
                <article className="home-community-card">
                    <span className="home-community-icon" aria-hidden="true"><Instagram size={25} strokeWidth={1.8} /></span>
                    <div className="home-community-copy">
                        <h2>Sugestões de melhorias</h2>
                        <p>Sua ideia pode tornar o Marai ainda melhor. Vamos conversar sobre ela?</p>
                    </div>
                    <button type="button" className="button secondary" aria-haspopup="dialog"
                        onClick={() => setHomeDialog('suggestions')}>
                        Enviar uma sugestão <ArrowRight size={16} aria-hidden="true" />
                    </button>
                </article>
                <article className="home-community-card home-community-support">
                    <span className="home-community-icon" aria-hidden="true"><PiggyBank size={29} strokeWidth={1.8} /></span>
                    <div className="home-community-copy">
                        <h2>Cofrinho do Marai</h2>
                        <p>Um carinho pelo projeto. Sua contribuição é voluntária e sempre bem-vinda.</p>
                    </div>
                    <button type="button" className="button home-support-button" aria-haspopup="dialog"
                        onClick={() => setHomeDialog('contribution')}>
                        Apoiar o Marai <ArrowRight size={16} aria-hidden="true" />
                    </button>
                </article>
            </section>
            <footer className="page-footer">
                <span>Feito para conversar, sem medo de errar.</span>
                <span>
                    marai <span className="green">✳</span>
                </span>
            </footer>
            {homeDialog === 'suggestions' && <SuggestionsModal onClose={() => setHomeDialog(null)} />}
            {homeDialog === 'contribution' && <ContributionModal onClose={() => setHomeDialog(null)} />}
        </main>
    );
}
