import { interests, traits } from './catalog';
import type { Language, Persona } from './types';

// Professional activities work at any generated adult age and do not imply
// qualifications, seniority, gender, a birthplace or a particular personality.
type Copy = readonly [string, string, string, string, string, string, string];
const languageIndex: Record<Language, number> = { pt: 0, en: 1, es: 2, fr: 3, de: 4, it: 5, ja: 6 };
const professions: Copy[] = [
    ['Fotografia', 'Photography', 'Fotografía', 'Photographie', 'Fotografie', 'Fotografia', '写真撮影'],
    ['Ilustração', 'Illustration', 'Ilustración', 'Illustration', 'Illustration', 'Illustrazione', 'イラスト制作'],
    ['Design gráfico', 'Graphic design', 'Diseño gráfico', 'Graphisme', 'Grafikdesign', 'Grafica', 'グラフィックデザイン'],
    ['Escrita criativa', 'Creative writing', 'Escritura creativa', 'Écriture créative', 'Kreatives Schreiben', 'Scrittura creativa', '創作活動'],
    ['Revisão de textos', 'Proofreading', 'Corrección de textos', 'Correction de textes', 'Korrekturlesen', 'Correzione di bozze', '校正'],
    ['Tradução', 'Translation', 'Traducción', 'Traduction', 'Übersetzung', 'Traduzione', '翻訳'],
    ['Edição de livros', 'Book editing', 'Edición de libros', 'Édition de livres', 'Buchredaktion', 'Editoria', '書籍編集'],
    ['Encadernação', 'Bookbinding', 'Encuadernación', 'Reliure', 'Buchbinderei', 'Legatoria', '製本'],
    ['Caligrafia', 'Calligraphy', 'Caligrafía', 'Calligraphie', 'Kalligrafie', 'Calligrafia', '書道'],
    ['Papelaria artesanal', 'Handmade stationery', 'Papelería artesanal', 'Papeterie artisanale', 'Handgefertigte Papeterie', 'Cartoleria artigianale', '手作り文具制作'],
    ['Cerâmica', 'Pottery', 'Cerámica', 'Céramique', 'Keramik', 'Ceramica', '陶芸'],
    ['Pintura artística', 'Painting', 'Pintura artística', 'Peinture artistique', 'Kunstmalerei', 'Pittura artistica', '絵画制作'],
    ['Escultura', 'Sculpture', 'Escultura', 'Sculpture', 'Bildhauerei', 'Scultura', '彫刻制作'],
    ['Gravura', 'Printmaking', 'Grabado', 'Gravure', 'Druckgrafik', 'Incisione', '版画制作'],
    ['Mosaicos', 'Mosaic making', 'Mosaicos', 'Mosaïque', 'Mosaikgestaltung', 'Mosaici', 'モザイク制作'],
    ['Bordado', 'Embroidery', 'Bordado', 'Broderie', 'Stickerei', 'Ricamo', '刺繍'],
    ['Crochê', 'Crochet', 'Ganchillo', 'Crochet', 'Häkeln', 'Uncinetto', 'かぎ針編み'],
    ['Tricô', 'Knitting', 'Tejido', 'Tricot', 'Stricken', 'Lavoro a maglia', '棒針編み'],
    ['Costura', 'Sewing', 'Costura', 'Couture', 'Nähen', 'Cucito', '裁縫'],
    ['Criação de acessórios', 'Accessory design', 'Diseño de accesorios', 'Création d’accessoires', 'Accessoiredesign', 'Creazione di accessori', 'アクセサリー制作'],
    ['Design de estampas', 'Pattern design', 'Diseño de estampados', 'Création de motifs', 'Musterdesign', 'Design di stampe', 'テキスタイル柄のデザイン'],
    ['Customização de roupas', 'Clothing customization', 'Personalización de ropa', 'Personnalisation de vêtements', 'Kleidungsgestaltung', 'Personalizzazione di abiti', '衣服のリメイク'],
    ['Restauração de móveis', 'Furniture restoration', 'Restauración de muebles', 'Restauration de meubles', 'Möbelrestaurierung', 'Restauro di mobili', '家具の修復'],
    ['Marcenaria artesanal', 'Woodcraft', 'Carpintería artesanal', 'Artisanat du bois', 'Holzhandwerk', 'Artigianato del legno', '木工'],
    ['Miniaturas', 'Miniature making', 'Miniaturas', 'Création de miniatures', 'Miniaturbau', 'Creazione di miniature', 'ミニチュア制作'],
    ['Criação de brinquedos', 'Toy making', 'Creación de juguetes', 'Création de jouets', 'Spielzeugherstellung', 'Creazione di giocattoli', 'おもちゃ制作'],
    ['Origami', 'Origami', 'Origami', 'Origami', 'Origami', 'Origami', '折り紙制作'],
    ['Arranjos florais', 'Flower arranging', 'Arreglos florales', 'Composition florale', 'Floristik', 'Composizioni floreali', 'フラワーアレンジメント'],
    ['Jardinagem', 'Gardening', 'Jardinería', 'Jardinage', 'Gartenpflege', 'Giardinaggio', '園芸'],
    ['Cultivo de hortas', 'Vegetable gardening', 'Cultivo de huertos', 'Culture potagère', 'Gemüseanbau', 'Orticoltura', '家庭菜園づくり'],
    ['Cultivo de ervas', 'Herb growing', 'Cultivo de hierbas', 'Culture de plantes aromatiques', 'Kräuteranbau', 'Coltivazione di erbe', 'ハーブ栽培'],
    ['Cuidados com plantas', 'Plant care', 'Cuidado de plantas', 'Entretien des plantes', 'Pflanzenpflege', 'Cura delle piante', '植物の手入れ'],
    ['Compostagem', 'Composting', 'Compostaje', 'Compostage', 'Kompostierung', 'Compostaggio', '堆肥づくり'],
    ['Educação ambiental', 'Environmental education', 'Educación ambiental', 'Éducation à l’environnement', 'Umweltbildung', 'Educazione ambientale', '環境学習の支援'],
    ['Artesanato reciclado', 'Recycled crafts', 'Artesanía reciclada', 'Artisanat recyclé', 'Recyclingkunst', 'Artigianato con materiali riciclati', 'リサイクル工作'],
    ['Culinária', 'Cooking', 'Cocina', 'Cuisine', 'Kochen', 'Cucina', '料理'],
    ['Panificação', 'Bread making', 'Panadería', 'Boulangerie', 'Brotbacken', 'Panificazione', 'パンづくり'],
    ['Confeitaria', 'Pastry making', 'Repostería', 'Pâtisserie', 'Konditorei', 'Pasticceria', '洋菓子づくり'],
    ['Chocolateria', 'Chocolate making', 'Chocolatería', 'Chocolaterie', 'Schokoladenherstellung', 'Cioccolateria', 'チョコレートづくり'],
    ['Produção de geleias', 'Jam making', 'Elaboración de mermeladas', 'Fabrication de confitures', 'Marmeladenherstellung', 'Produzione di marmellate', 'ジャムづくり'],
    ['Preparo de cafés', 'Coffee preparation', 'Preparación de café', 'Préparation du café', 'Kaffeezubereitung', 'Preparazione del caffè', 'コーヒーの抽出'],
    ['Preparo de chás', 'Tea preparation', 'Preparación de té', 'Préparation du thé', 'Teezubereitung', 'Preparazione del tè', 'お茶の調製'],
    ['Pesquisa de receitas', 'Recipe research', 'Investigación de recetas', 'Recherche de recettes', 'Rezeptrecherche', 'Ricerca di ricette', 'レシピの研究'],
    ['Fotografia gastronômica', 'Food photography', 'Fotografía gastronómica', 'Photographie culinaire', 'Foodfotografie', 'Fotografia gastronomica', '料理写真の撮影'],
    ['Organização de piqueniques', 'Picnic planning', 'Organización de pícnics', 'Organisation de pique-niques', 'Picknickplanung', 'Organizzazione di picnic', 'ピクニックの企画'],
    ['Produção musical', 'Music production', 'Producción musical', 'Production musicale', 'Musikproduktion', 'Produzione musicale', '音楽制作'],
    ['Composição musical', 'Songwriting', 'Composición musical', 'Composition musicale', 'Musikkomposition', 'Composizione musicale', '作曲'],
    ['Canto', 'Singing', 'Canto', 'Chant', 'Gesang', 'Canto', '歌唱'],
    ['Violão', 'Acoustic guitar', 'Guitarra acústica', 'Guitare acoustique', 'Akustikgitarre', 'Chitarra acustica', 'アコースティックギター演奏'],
    ['Piano', 'Piano', 'Piano', 'Piano', 'Klavier', 'Pianoforte', 'ピアノ演奏'],
    ['Percussão', 'Percussion', 'Percusión', 'Percussions', 'Schlagwerk', 'Percussioni', '打楽器演奏'],
    ['Criação de paisagens sonoras', 'Soundscape design', 'Diseño de paisajes sonoros', 'Création de paysages sonores', 'Klanglandschaftsgestaltung', 'Creazione di paesaggi sonori', 'サウンドスケープ制作'],
    ['Edição de áudio', 'Audio editing', 'Edición de audio', 'Montage audio', 'Audiobearbeitung', 'Montaggio audio', '音声編集'],
    ['Produção de podcasts', 'Podcast production', 'Producción de pódcast', 'Production de podcasts', 'Podcastproduktion', 'Produzione di podcast', 'ポッドキャスト制作'],
    ['Locução', 'Voice-over work', 'Locución', 'Voix off', 'Sprecherarbeit', 'Lavoro di voce fuori campo', 'ナレーション'],
    ['Contação de histórias', 'Storytelling', 'Narración de cuentos', 'Art du conte', 'Geschichtenerzählen', 'Narrazione di storie', '読み聞かせ'],
    ['Teatro de bonecos', 'Puppetry', 'Teatro de títeres', 'Théâtre de marionnettes', 'Puppentheater', 'Teatro di burattini', '人形劇'],
    ['Criação de figurinos', 'Costume design', 'Diseño de vestuario', 'Création de costumes', 'Kostümgestaltung', 'Creazione di costumi', '舞台衣装制作'],
    ['Cenografia', 'Set design', 'Escenografía', 'Scénographie', 'Bühnenbild', 'Scenografia', '舞台美術'],
    ['Maquiagem artística', 'Artistic makeup', 'Maquillaje artístico', 'Maquillage artistique', 'Künstlerisches Make-up', 'Trucco artistico', 'アートメイクアップ'],
    ['Design de jogos', 'Game design', 'Diseño de juegos', 'Conception de jeux', 'Spieldesign', 'Design di giochi', 'ゲームデザイン'],
    ['Jogos de tabuleiro', 'Board game creation', 'Creación de juegos de mesa', 'Création de jeux de société', 'Brettspielentwicklung', 'Creazione di giochi da tavolo', 'ボードゲーム制作'],
    ['Criação de quebra-cabeças', 'Puzzle creation', 'Creación de rompecabezas', 'Création de casse-têtes', 'Rätselgestaltung', 'Creazione di rompicapi', 'パズル制作'],
    ['Desenvolvimento de sites', 'Website development', 'Desarrollo web', 'Développement de sites web', 'Webentwicklung', 'Sviluppo di siti web', 'ウェブサイト制作'],
    ['Design de interfaces', 'Interface design', 'Diseño de interfaces', 'Conception d’interfaces', 'Interfacedesign', 'Design di interfacce', 'インターフェースデザイン'],
    ['Animação digital', 'Digital animation', 'Animación digital', 'Animation numérique', 'Digitale Animation', 'Animazione digitale', 'デジタルアニメ制作'],
    ['Modelagem 3D', '3D modeling', 'Modelado 3D', 'Modélisation 3D', '3D-Modellierung', 'Modellazione 3D', '3Dモデリング'],
    ['Arte em pixels', 'Pixel art', 'Arte de píxeles', 'Pixel art', 'Pixelkunst', 'Pixel art', 'ピクセルアート制作'],
    ['Edição de vídeos', 'Video editing', 'Edición de vídeo', 'Montage vidéo', 'Videoschnitt', 'Montaggio video', '動画編集'],
    ['Produção de curtas', 'Short film production', 'Producción de cortometrajes', 'Production de courts métrages', 'Kurzfilmproduktion', 'Produzione di cortometraggi', '短編映画制作'],
    ['Roteiros audiovisuais', 'Screenwriting', 'Guion audiovisual', 'Écriture de scénarios', 'Drehbuchschreiben', 'Sceneggiatura', '脚本制作'],
    ['Legendagem', 'Subtitling', 'Subtitulado', 'Sous-titrage', 'Untertitelung', 'Sottotitolazione', '字幕制作'],
    ['Audiodescrição', 'Audio description', 'Audiodescripción', 'Audiodescription', 'Audiodeskription', 'Audiodescrizione', '音声ガイド制作'],
    ['Organização de arquivos', 'Archive organization', 'Organización de archivos', 'Organisation d’archives', 'Archivorganisation', 'Organizzazione di archivi', '資料整理'],
    ['Catalogação de coleções', 'Collection cataloguing', 'Catalogación de colecciones', 'Catalogage de collections', 'Sammlungskatalogisierung', 'Catalogazione di collezioni', 'コレクションの目録作成'],
    ['Pesquisa de histórias locais', 'Local history research', 'Investigación de historias locales', 'Recherche d’histoire locale', 'Heimatgeschichtliche Recherche', 'Ricerca di storia locale', '地域の歴史調査'],
    ['Organização de exposições', 'Exhibition planning', 'Organización de exposiciones', 'Organisation d’expositions', 'Ausstellungsplanung', 'Organizzazione di mostre', '展示会の企画'],
    ['Mediação cultural', 'Cultural mediation', 'Mediación cultural', 'Médiation culturelle', 'Kulturvermittlung', 'Mediazione culturale', '文化交流の支援'],
    ['Oficinas criativas', 'Creative workshops', 'Talleres creativos', 'Ateliers créatifs', 'Kreativworkshops', 'Laboratori creativi', '創作ワークショップの運営'],
    ['Clubes de leitura', 'Book club coordination', 'Coordinación de clubes de lectura', 'Animation de clubs de lecture', 'Lesekreisorganisation', 'Organizzazione di gruppi di lettura', '読書会の運営'],
    ['Organização de eventos', 'Event planning', 'Organización de eventos', 'Organisation d’événements', 'Veranstaltungsplanung', 'Organizzazione di eventi', 'イベント企画'],
    ['Decoração de ambientes', 'Space decoration', 'Decoración de espacios', 'Décoration d’espaces', 'Raumdekoration', 'Decorazione di ambienti', '空間の装飾'],
    ['Vitrinismo', 'Window display design', 'Diseño de escaparates', 'Création de vitrines', 'Schaufenstergestaltung', 'Allestimento di vetrine', 'ショーウィンドウの装飾'],
    ['Embalagens criativas', 'Creative packaging', 'Embalajes creativos', 'Emballages créatifs', 'Kreative Verpackungsgestaltung', 'Confezioni creative', 'ラッピング制作'],
    ['Criação de presentes', 'Gift making', 'Creación de regalos', 'Création de cadeaux', 'Geschenkgestaltung', 'Creazione di regali', '贈り物づくり'],
    ['Produção de velas', 'Candle making', 'Elaboración de velas', 'Fabrication de bougies', 'Kerzenherstellung', 'Produzione di candele', 'キャンドルづくり'],
    ['Sabonetes artesanais', 'Handmade soap making', 'Jabones artesanales', 'Savons artisanaux', 'Handgemachte Seifen', 'Saponi artigianali', '手作り石けん制作'],
    ['Cuidados com animais', 'Pet care', 'Cuidado de animales', 'Garde d’animaux', 'Tierbetreuung', 'Cura degli animali', 'ペットの世話'],
    ['Fotografia de animais', 'Pet photography', 'Fotografía de animales', 'Photographie animalière', 'Tierfotografie', 'Fotografia di animali', '動物写真の撮影'],
    ['Organização de passeios', 'Outing planning', 'Organización de paseos', 'Organisation de sorties', 'Ausflugsplanung', 'Organizzazione di passeggiate', '散策の企画'],
    ['Roteiros culturais', 'Cultural itinerary planning', 'Rutas culturales', 'Création de parcours culturels', 'Kulturelle Routenplanung', 'Itinerari culturali', '文化散策コースの企画'],
    ['Mapas ilustrados', 'Illustrated maps', 'Mapas ilustrados', 'Cartes illustrées', 'Illustrierte Karten', 'Mappe illustrate', 'イラストマップ制作'],
    ['Diários de viagem', 'Travel journaling', 'Diarios de viaje', 'Carnets de voyage', 'Reisetagebücher', 'Diari di viaggio', '旅日記の制作'],
    ['Organização de feiras', 'Fair organization', 'Organización de ferias', 'Organisation de marchés', 'Marktorganisation', 'Organizzazione di fiere', 'マルシェの企画'],
    ['Comércio de artesanato', 'Craft sales', 'Venta de artesanía', 'Vente d’artisanat', 'Kunsthandwerkshandel', 'Vendita di artigianato', '手工芸品の販売'],
    ['Atendimento em livraria', 'Bookshop assistance', 'Atención en librerías', 'Accueil en librairie', 'Buchhandelsassistenz', 'Assistenza in libreria', '書店の接客'],
    ['Atendimento em cafeteria', 'Café service', 'Atención en cafeterías', 'Service en café', 'Caféservice', 'Servizio in caffetteria', 'カフェの接客'],
    ['Organização de espaços', 'Space organizing', 'Organización de espacios', 'Organisation d’espaces', 'Raumorganisation', 'Organizzazione di spazi', '空間の整理'],
    ['Assistência virtual', 'Virtual assistance', 'Asistencia virtual', 'Assistance virtuelle', 'Virtuelle Assistenz', 'Assistenza virtuale', 'オンライン事務支援'],
    ['Criação de materiais educativos', 'Educational material creation', 'Creación de materiales educativos', 'Création de supports éducatifs', 'Erstellung von Lernmaterialien', 'Creazione di materiali educativi', '教材制作'],
];

// Place names are proper nouns: they remain valid in every interface language.
export const originOptions = [
    'São Paulo', 'Rio de Janeiro', 'Belo Horizonte', 'Curitiba', 'Porto Alegre',
    'Florianópolis', 'Salvador', 'Recife', 'Fortaleza', 'Belém',
    'Manaus', 'Brasília', 'Goiânia', 'Natal', 'João Pessoa',
    'Maceió', 'Aracaju', 'Vitória', 'Ouro Preto', 'Paraty',
    'Lisboa', 'Porto', 'Coimbra', 'Braga', 'Funchal',
    'Madrid', 'Barcelona', 'Sevilla', 'Valencia', 'Granada',
    'Paris', 'Lyon', 'Marseille', 'Toulouse', 'Bordeaux',
    'Roma', 'Firenze', 'Bologna', 'Venezia', 'Torino',
    'Berlin', 'Hamburg', 'München', 'Köln', 'Dresden',
    'London', 'Manchester', 'Bristol', 'York', 'Edinburgh',
    'Dublin', 'Galway', 'Amsterdam', 'Utrecht', 'Bruxelles',
    'Zürich', 'Wien', 'Praha', 'Kraków', 'Budapest',
    'København', 'Stockholm', 'Oslo', 'Helsinki', 'Reykjavík',
    'Tokyo', 'Kyoto', 'Osaka', 'Nara', 'Sapporo',
    'Seoul', 'Busan', 'Taipei', 'Singapore', 'Bangkok',
    'Hanoi', 'Kuala Lumpur', 'Jakarta', 'Manila', 'Mumbai',
    'Buenos Aires', 'Córdoba', 'Montevideo', 'Santiago', 'Valparaíso',
    'Lima', 'Cusco', 'Bogotá', 'Medellín', 'Quito',
    'Ciudad de México', 'Oaxaca', 'Montréal', 'Vancouver', 'Toronto',
    'Cape Town', 'Marrakech', 'Nairobi', 'Sydney', 'Wellington',
] as const;

export const ageOptions = Array.from({ length: 100 }, (_, index) => index + 18);

// Ten independent memories × ten compatible present-day outlooks give 100
// prepared biographies per language. None fixes age, job, origin or interests.
const memories: Copy[] = [
    ['Aprendeu que pequenos gestos podem transformar um dia.', 'Learned that small gestures can transform a day.', 'Aprendió que los pequeños gestos pueden transformar un día.', 'A appris que de petits gestes peuvent transformer une journée.', 'Hat gelernt, dass kleine Gesten einen Tag verändern können.', 'Ha imparato che i piccoli gesti possono trasformare una giornata.', '小さな心遣いが一日を変えることを学んできた。'],
    ['Guarda lembranças de encontros que trouxeram novas perspectivas.', 'Cherishes encounters that brought new perspectives.', 'Guarda recuerdos de encuentros que aportaron nuevas perspectivas.', 'Garde le souvenir de rencontres qui ont apporté de nouvelles perspectives.', 'Bewahrt Erinnerungen an Begegnungen, die neue Perspektiven eröffneten.', 'Conserva ricordi di incontri che hanno offerto nuove prospettive.', '新しい視点をくれた出会いを大切にしている。'],
    ['Descobriu que cada pessoa tem uma história que merece ser ouvida.', 'Discovered that everyone has a story worth hearing.', 'Descubrió que cada persona tiene una historia que merece ser escuchada.', 'A découvert que chaque personne a une histoire qui mérite d’être écoutée.', 'Hat entdeckt, dass jeder Mensch eine Geschichte hat, die gehört werden sollte.', 'Ha scoperto che ogni persona ha una storia che merita ascolto.', '誰にでも耳を傾ける価値のある物語があると気づいた。'],
    ['Já mudou de ideia depois de uma conversa inesperada.', 'Has changed an opinion after an unexpected conversation.', 'Ha cambiado de opinión después de una conversación inesperada.', 'A déjà changé d’avis après une conversation inattendue.', 'Hat nach einem unerwarteten Gespräch schon die Meinung geändert.', 'Ha già cambiato idea dopo una conversazione inaspettata.', '思いがけない会話で考えが変わった経験がある。'],
    ['Encontrou aprendizados em situações comuns do cotidiano.', 'Found lessons in ordinary everyday situations.', 'Encontró aprendizajes en situaciones cotidianas.', 'A trouvé des enseignements dans les situations du quotidien.', 'Hat aus ganz alltäglichen Situationen gelernt.', 'Ha trovato insegnamenti nelle situazioni quotidiane.', '何気ない日常の中から学びを見つけてきた。'],
    ['Aprendeu a olhar para os próprios erros como oportunidades de aprender.', 'Learned to see mistakes as opportunities to learn.', 'Aprendió a ver sus errores como oportunidades para aprender.', 'A appris à voir ses erreurs comme des occasions d’apprendre.', 'Hat gelernt, eigene Fehler als Lernmöglichkeiten zu sehen.', 'Ha imparato a vedere gli errori come occasioni per imparare.', '失敗を学ぶ機会として受け止めるようになった。'],
    ['Tem boas lembranças de ideias compartilhadas sem pressa.', 'Has fond memories of sharing ideas without rushing.', 'Tiene buenos recuerdos de ideas compartidas sin prisas.', 'Garde de bons souvenirs d’idées partagées sans se presser.', 'Erinnert sich gern an einen ungezwungenen Austausch von Ideen.', 'Ha bei ricordi di idee condivise senza fretta.', 'ゆっくりと考えを分かち合った時間を懐かしく思っている。'],
    ['Percebeu que uma boa pergunta pode abrir caminhos inesperados.', 'Realized that a good question can open unexpected paths.', 'Comprendió que una buena pregunta puede abrir caminos inesperados.', 'A compris qu’une bonne question peut ouvrir des chemins inattendus.', 'Hat erkannt, dass eine gute Frage unerwartete Wege öffnen kann.', 'Ha capito che una buona domanda può aprire strade inaspettate.', 'よい問いが思いがけない道を開くと気づいた。'],
    ['Guarda com carinho pequenos momentos que pareciam sem importância.', 'Fondly remembers small moments that once seemed unimportant.', 'Recuerda con cariño pequeños momentos que parecían insignificantes.', 'Se souvient avec tendresse de petits moments qui semblaient anodins.', 'Denkt gern an kleine Momente zurück, die zunächst unwichtig schienen.', 'Ricorda con affetto piccoli momenti che sembravano insignificanti.', '大したことがないと思っていた小さな時間を大切に覚えている。'],
    ['Descobriu que não é preciso ter todas as respostas para criar uma boa conexão.', 'Discovered that meaningful connections do not require having all the answers.', 'Descubrió que no hace falta tener todas las respuestas para conectar de verdad.', 'A découvert qu’il n’est pas nécessaire de tout savoir pour créer un vrai lien.', 'Hat entdeckt, dass gute Verbindungen nicht alle Antworten voraussetzen.', 'Ha scoperto che non serve avere tutte le risposte per creare un bel legame.', 'すべての答えを知らなくても心は通じ合えると気づいた。'],
];

const outlooks: Copy[] = [
    ['Valoriza amizades em que cada pessoa pode ser quem é.', 'Values friendships where everyone can be themselves.', 'Valora las amistades en las que cada persona puede ser quien es.', 'Apprécie les amitiés où chacun peut être soi-même.', 'Schätzt Freundschaften, in denen alle sie selbst sein können.', 'Apprezza le amicizie in cui ognuno può essere sé stesso.', 'ありのままでいられる友情を大切にしている。'],
    ['Acredita que sempre existe espaço para aprender algo novo.', 'Believes there is always room to learn something new.', 'Cree que siempre hay espacio para aprender algo nuevo.', 'Pense qu’il y a toujours quelque chose de nouveau à apprendre.', 'Glaubt, dass es immer etwas Neues zu lernen gibt.', 'Crede che ci sia sempre spazio per imparare qualcosa di nuovo.', 'いつでも新しく学べることがあると信じている。'],
    ['Gosta de encontrar significado nos detalhes do dia a dia.', 'Likes finding meaning in everyday details.', 'Le gusta encontrar significado en los detalles cotidianos.', 'Aime trouver du sens dans les détails du quotidien.', 'Findet gern Bedeutung in den kleinen Dingen des Alltags.', 'Ama trovare significato nei dettagli quotidiani.', '日々の細かなことに意味を見つけるのが好き。'],
    ['Considera o respeito uma parte essencial de qualquer troca.', 'Considers respect essential to any exchange.', 'Considera el respeto esencial en cualquier intercambio.', 'Considère le respect comme essentiel à tout échange.', 'Hält Respekt bei jedem Austausch für unverzichtbar.', 'Considera il rispetto essenziale in ogni scambio.', 'どんなやり取りでも尊重する気持ちが大切だと思っている。'],
    ['Tem carinho por lembranças simples e encontros sinceros.', 'Has a soft spot for simple memories and sincere encounters.', 'Siente cariño por los recuerdos sencillos y los encuentros sinceros.', 'Aime les souvenirs simples et les rencontres sincères.', 'Hat eine besondere Zuneigung zu einfachen Erinnerungen und ehrlichen Begegnungen.', 'Ha un debole per i ricordi semplici e gli incontri sinceri.', '素朴な思い出と心のこもった出会いを大事にしている。'],
    ['Prefere construir confiança aos poucos, sem exigir perfeição.', 'Prefers building trust gradually, without expecting perfection.', 'Prefiere construir confianza poco a poco, sin exigir perfección.', 'Préfère construire la confiance petit à petit, sans exiger la perfection.', 'Baut Vertrauen lieber allmählich auf, ohne Perfektion zu verlangen.', 'Preferisce costruire fiducia poco alla volta, senza pretendere perfezione.', '完璧を求めず少しずつ信頼を築きたいと思っている。'],
    ['Vê as diferenças como uma chance de conhecer outras perspectivas.', 'Sees differences as a chance to discover other perspectives.', 'Ve las diferencias como una oportunidad de conocer otras perspectivas.', 'Voit les différences comme une occasion de découvrir d’autres perspectives.', 'Sieht Unterschiede als Chance, andere Perspektiven kennenzulernen.', 'Vede le differenze come un’occasione per conoscere altre prospettive.', '違いを新しい視点に出会う機会と考えている。'],
    ['Acha importante poder mudar de opinião ao descobrir algo novo.', 'Thinks it matters to be able to change an opinion when learning something new.', 'Cree importante poder cambiar de opinión al descubrir algo nuevo.', 'Trouve important de pouvoir changer d’avis en découvrant quelque chose.', 'Findet es wichtig, bei neuen Erkenntnissen die Meinung ändern zu können.', 'Ritiene importante poter cambiare idea quando scopre qualcosa di nuovo.', '新しいことを知ったら考えを変えてもよいと思っている。'],
    ['Valoriza a liberdade de conversar sem competir para ter razão.', 'Values conversations without competing to be right.', 'Valora conversar sin competir por tener la razón.', 'Apprécie les échanges où il ne s’agit pas de gagner un débat.', 'Schätzt Gespräche, bei denen niemand unbedingt recht haben muss.', 'Apprezza le conversazioni senza gare per avere ragione.', '正しさを競わずに話し合えることを大切にしている。'],
    ['Acredita que boas conexões se constroem com atenção e autenticidade.', 'Believes good connections grow through attention and authenticity.', 'Cree que las buenas conexiones se construyen con atención y autenticidad.', 'Pense que les vrais liens se construisent avec attention et authenticité.', 'Glaubt, dass gute Verbindungen durch Aufmerksamkeit und Echtheit wachsen.', 'Crede che i bei legami crescano con attenzione e autenticità.', '心を配り自分らしくいることでよい関係が育つと信じている。'],
];

export function personaOptions(language: Language) {
    const column = languageIndex[language];
    return {
        profession: professions.map(row => row[column]),
        age: ageOptions,
        origin: originOptions,
        biography: memories.flatMap(memory => outlooks.map(outlook =>
            `${memory[column]}${language === 'ja' ? '' : ' '}${outlook[column]}`)),
    };
}

function shuffled<T>(values: readonly T[]): T[] {
    const result = [...values];
    for (let i = result.length - 1; i > 0; i--) {
        const other = Math.floor(Math.random() * (i + 1));
        [result[i], result[other]] = [result[other], result[i]];
    }
    return result;
}

function cycle(size: number) {
    let remaining: number[] = [];
    let previous = -1;
    return () => {
        if (!remaining.length) {
            remaining = shuffled(Array.from({ length: size }, (_, index) => index));
            // Do not repeat the last option at a cycle boundary.
            if (remaining.at(-1) === previous) {
                [remaining[0], remaining[size - 1]] = [remaining[size - 1], remaining[0]];
            }
        }
        previous = remaining.pop()!;
        return previous;
    };
}

export function createPersonaRandomizer() {
    const next = { profession: cycle(100), age: cycle(100), origin: cycle(100), biography: cycle(100) };
    let previousStyle: Persona['style'] | undefined;
    return (language: Language): Persona => {
        const options = personaOptions(language);
        const styles: Persona['style'][] = ['balanced', 'talkative', 'listener'];
        const style = shuffled(styles.filter(value => value !== previousStyle))[0];
        previousStyle = style;
        const selectedTraits = shuffled(traits.filter(trait =>
            !(style === 'talkative' && trait === 'Introvertido') &&
            !(style === 'listener' && trait === 'Extrovertido'),
        )).reduce<string[]>((selected, trait) => {
            const opposite = trait === 'Introvertido' ? 'Extrovertido' : trait === 'Extrovertido' ? 'Introvertido' : '';
            if (selected.length < 3 && !selected.includes(opposite)) selected.push(trait);
            return selected;
        }, []);
        return {
            description_language: language,
            profession: options.profession[next.profession()],
            age: options.age[next.age()],
            origin: options.origin[next.origin()],
            biography: options.biography[next.biography()],
            traits: selectedTraits,
            interests: shuffled(interests).slice(0, 3 + Math.floor(Math.random() * 2)),
            style,
            preferences: {},
        };
    };
}
