# IA pessoal e capacidade compartilhada do Marai

## Fluxo e privacidade

Em **Seu espaço → Minha Inteligência Artificial**, cada pessoa pode conectar Gemini, Groq, OpenRouter ou Speechify. A conta é opcional. Para conversa, incluindo moderação e resumo, a preferência é Gemini pessoal, Groq pessoal, OpenRouter pessoal e recursos institucionais elegíveis. A transcrição usa Groq e a voz usa Speechify com prioridades independentes. A sugestão da página inicial pode ser dispensada por conta e navegador. As trocas acontecem sem notificações durante a conversa.

As chaves digitadas chegam ao backend somente durante a conexão ou substituição. A validação consulta metadados autenticados. Ela confirma disponibilidade anunciada de modelos e vozes. Uma geração posterior ainda pode encontrar uma política do projeto, cota ou indisponibilidade diferente. O backend armazena ciphertext AES-256-GCM com nonce aleatório de 96 bits e autentica a versão da chave, o usuário e o provedor. A desconexão remove o registro ativo. Backups do PostgreSQL seguem a retenção da instituição. A revogação no provedor também invalida eventuais cópias anteriores.

OpenRouter pessoal usa uma chave criada manualmente em https://openrouter.ai/settings/keys. O usuário abre a página em outra aba, cria uma chave chamada Marai, copia e cola no campo protegido e seleciona Validar e conectar. O backend valida a chave com GET /api/v1/key e a armazena com a mesma criptografia dos demais provedores. A requisição de inferência usa exclusivamente `openrouter/free`, preço máximo zero para entrada e saída e `data_collection=deny`. A revogação no provedor é feita pelo proprietário no painel de chaves. [Chaves OpenRouter](https://learn.openrouter.ai/courses/first-request/create-an-api-key)

## Conta institucional e cotas

A instituição informou que atende adultos no Brasil. Restrinja efetivamente o acesso de acordo com esse público. Avalie se o uso profissional ou institucional, a privacidade e os avisos aos participantes atendem aos termos. O Google pode usar o conteúdo do nível gratuito para melhorar seus produtos e orienta a não transmitir informações pessoais, confidenciais ou sensíveis. A Speechify prevê condições adicionais para conceder acesso a terceiros. A opção de voz institucional depende também de confirmação do plano gratuito e do estado de recargas na conta da API de voz. [Termos Gemini](https://ai.google.dev/gemini-api/terms) · [Groq](https://console.groq.com/docs/legal/services-agreement) · [Speechify API](https://speechify.com/terms-ai-voice-api/) · [OpenRouter](https://openrouter.ai/terms)

O servidor aceita uma única chave compartilhada por provedor. A rotação das cinco contas Gemini ou seis contas Groq para ampliar o limite da mesma aplicação ficou fora da configuração de produção. A Groq proíbe expressamente coordenar organizações para exceder limites. O Google exige respeitar os limites documentados. A ausência de faturamento, a duração do piloto e a autorização da instituição não constituem exceção concedida pelo provedor. [Política Groq](https://console.groq.com/docs/legal/ai-policy) · [Termos Google APIs](https://developers.google.com/terms)

Cada requisição de inferência reserva capacidade no PostgreSQL antes de chamar a API. A reserva considera grupo de cota e modelo, consumo por janela, concorrência total e por usuário. Uma segunda transação curta liquida a reserva e registra o uso informado. O processamento externo ocorre fora dessas duas transações. Operações interrompidas deixam a estimativa debitada e liberam a vaga ao expirar a reserva. A seleção de recursos compartilhados considera bloqueios, pressão da cota, operações em andamento, preferência de modelo e histórico da chave. O banco reavalia a capacidade sob lock. Há um limite de espera de dois segundos pelo lock. A ordem entre provedores pessoais é fixa.

O grupo `unmapped` reúne conservadoramente chaves de mesmo provedor e modelo cuja organização ou projeto não foi identificado. Os contadores configurados são agregados. Um 429 de uma chave sem grupo confirmado suspende essa chave e impede trocar por outra de grupo desconhecido na mesma solicitação. Outros usuários com chaves distintas ainda podem usar o saldo agregado. Para grupos confirmados, o 429 suspende o grupo. Quando a instituição conhece o projeto ou organização, pode mapear o SHA-256 hexadecimal da **chave**, sem publicá-la, para uma identificação interna. Chaves que compartilham uma cota devem usar o mesmo grupo. Os contadores locais só veem o trabalho feito pelo Marai. O limite real e os cabeçalhos do provedor prevalecem. O sistema mantém as reservas de tokens pelo limite conservador quando a API omite o consumo. Não há teto diário de mensagens por usuário. [Limites da Groq](https://console.groq.com/docs/rate-limits)

## Configuração do Worker

Use **Workers & Pages → marai-api → Settings → Variables and Secrets**. Secrets têm tipo **Secret**. As variáveis restantes usam tipo **Text**, inclusive as que contêm JSON. Preserve as credenciais existentes de autenticação, e-mail, tradução e o binding Hyperdrive.

| Secret | Valor |
| --- | --- |
| `AI_KEYRING` | Objeto JSON com a versão e 32 bytes aleatórios em hexadecimal. Obrigatório para credenciais pessoais. |
| `OPENROUTER_API_KEY` | Opcional. Uma chave de inferência da conta gratuita da instituição. A conexão pessoal por PKCE funciona sem ela. |
| `GEMINI_API_KEY`, `GROQ_API_KEY`, `SPEECHIFY_API_KEY` | Uma por serviço institucional autorizado. Reutilize os Secrets existentes correspondentes. |

Para criar o primeiro valor de `AI_KEYRING` no Windows, a partir da raiz, o comando abaixo copia o JSON para a área de transferência sem exibi-lo. Cole-o no campo Secret. Guarde uma cópia em cofre institucional e limpe a área de transferência após salvar. Nunca substitua uma versão existente por outro valor. Para rotação, acrescente uma nova versão ao mesmo JSON e atualize `AI_KEY_VERSION`. Mantenha as versões anteriores enquanto existirem registros criptografados com elas.

```powershell
.\.venv\Scripts\python.exe -c "import json,secrets; print(json.dumps(dict(v1=secrets.token_hex(32))))" | Set-Clipboard
```

| Variável | Configuração inicial |
| --- | --- |
| `AI_KEY_VERSION` | `v1` |
| `SHARED_GEMINI_ENABLED` | `false` até verificar elegibilidade, privacidade e acesso da conta compartilhada da instituição. Habilite com `true` após essa verificação. |
| `SHARED_SPEECHIFY_ENABLED` | `false` até confirmar os direitos de uso da conta institucional e o bloqueio de cobranças. |
| `TTS_PROVIDER` | `speechify` |
| `AI_SHARED_MODELS` | `{}` bloqueia Gemini, Groq e Speechify compartilhados no Worker. Para manter conversação, transcrição e voz institucionais, preencha antes de publicar com os modelos efetivamente gratuitos e habilitados para suas contas. |
| `AI_SHARED_MARGIN` | `0.20` reserva 20% das cotas configuradas para a modalidade compartilhada. |
| `AI_QUOTA_LIMITS` | JSON com `groups` e `limits`. Informe os limites do painel de cada provedor. |
| `DIAGNOSTICS_SAMPLE_PERCENT` | `0` normalmente. Use `1` temporariamente para amostragem de diagnóstico se o destino de logs da instituição estiver habilitado dentro do Free. |

Exemplo de lista de modelos se os quatro identificadores estiverem autorizados nas respectivas contas. Valide os identificadores de moderação e resumo se tiver definido modelos diferentes.

```json
{"gemini":["gemini-3.5-flash-lite"],"groq":["openai/gpt-oss-120b","whisper-large-v3-turbo"],"speechify":["simba-3.5"]}
```

Exemplo conservador somente para a rota OpenRouter compartilhada de uma conta com 20 RPM e 50 RPD. Adicione entradas para as outras rotas antes do uso. Os campos aceitos são `rpm`, `rpd`, `tpm`, `tpd`, `characters` por dia, `concurrent` e `per_user_concurrent`. Se não informar os limites de concorrência, os padrões são 16 e 2 por grupo e modelo. Uma conta que tenha habilitado faturamento exige verificação separada. O código não inspeciona a fatura nem altera o plano de uma conta.

```json
{"groups":{},"limits":{"openrouter/unmapped/openrouter/free":{"rpm":20,"rpd":50,"concurrent":4,"per_user_concurrent":1}}}
```

Para usar OpenRouter pessoal, configure o cofre de chaves do Marai. Cada usuário cria e valida sua própria chave na seção de configurações. O Secret OPENROUTER_API_KEY continua sendo opcional para a conta compartilhada. O fluxo de autorização automática anterior foi substituído pela conexão manual. **Não habilite recarga automática.**

## Testes, migration e publicação pelo responsável

Os comandos abaixo usam PowerShell, a raiz do repositório, o ambiente Python de desenvolvimento, Node e uv. A primeira sequência usa SQLite temporário para os testes. A última etapa do Wrangler gera um relatório de empacotamento local.

```powershell
$env:DATABASE_URL = 'sqlite://'
$env:OAUTH_STATE_SECRET = 'somente-testes-locais'
.\.venv\Scripts\python.exe -m pytest backend/tests -q
if ($LASTEXITCODE) { throw 'Falha no backend' }
Remove-Item Env:DATABASE_URL,Env:OAUTH_STATE_SECRET
npm.cmd --prefix frontend test
if ($LASTEXITCODE) { throw 'Falha no frontend' }
npm.cmd --prefix frontend run build:cloudflare
if ($LASTEXITCODE) { throw 'Falha no build do frontend' }
Push-Location backend
try {
    npm.cmd run worker:sync
    if ($LASTEXITCODE) { throw 'Falha ao preparar dependências do Worker' }
    npm.cmd run worker:check
    if ($LASTEXITCODE) { throw 'Falha no empacotamento da API' }
    npm.cmd run worker:check:password
    if ($LASTEXITCODE) { throw 'Falha no empacotamento' }
} finally { Pop-Location }
```

A revisão Alembic `005` cria `ai_credentials`, `ai_grants` e `ai_capacity`. As duas primeiras usam chaves estrangeiras com exclusão em cascata para conta e sessão, respectivamente. Execute primeiro em um PostgreSQL de homologação. Para o banco destinado à publicação, faça backup e confirme o destino antes de repetir o procedimento. Use a conexão PostgreSQL direta com TLS. O prompt protegido recebe uma URL SQLAlchemy `postgresql+psycopg` do seu ambiente. Execute esta etapa numa nova sessão do PowerShell.

```powershell
$quotaConnection = Read-Host 'URL SQLAlchemy do PostgreSQL escolhido, com TLS' -AsSecureString
$env:DATABASE_URL = [Net.NetworkCredential]::new('', $quotaConnection).Password
Push-Location backend
try {
    ..\.venv\Scripts\python.exe -m alembic current
    if ($LASTEXITCODE) { throw 'Falha ao consultar a revisão' }
    ..\.venv\Scripts\python.exe -m alembic upgrade 006
    if ($LASTEXITCODE) { throw 'Falha na migration' }
    ..\.venv\Scripts\python.exe -m alembic current
} finally {
    Pop-Location
    Remove-Item Env:DATABASE_URL
    $quotaConnection.Dispose()
}
```

Após validar cotas, termos, Secrets, migration e artefatos, a publicação manual pelo responsável usa a configuração existente do Worker. A opção `--keep-vars` conserva as variáveis cadastradas no dashboard. Confira a conta e o nome do Worker no Wrangler. Este é o único bloco abaixo que publica uma versão.

```powershell
Push-Location backend
try {
    .\node_modules\.bin\wrangler.cmd whoami
    if ($LASTEXITCODE) { throw 'Confira a autenticação do Wrangler' }
    .\node_modules\.bin\wrangler.cmd deploy --config wrangler-password.jsonc
    if ($LASTEXITCODE) { throw 'Falha na publicação do Worker privado de senhas' }
    .\node_modules\.bin\wrangler.cmd deploy --keep-vars
    if ($LASTEXITCODE) { throw 'Falha na publicação' }
} finally { Pop-Location }
```

Valide com uma conta adulta autorizada da instituição, um turno benigno e uma gravação curta. Confira o retorno do OpenRouter em Safari/iOS e Chrome/Android, a ausência de chaves nas respostas, o estado após desconectar e o funcionamento de texto quando a voz estiver indisponível. Compare CPU e duração no painel Workers, erros, conexões no Hyperdrive e consumo nos painéis dos provedores com o mesmo conjunto pequeno de interações. Os resultados de reservas concorrentes em PostgreSQL local não medem a capacidade de conversações simultâneas na infraestrutura real. [Limites Workers](https://developers.cloudflare.com/workers/platform/limits/) · [Ciclo de conexões Hyperdrive](https://developers.cloudflare.com/hyperdrive/concepts/connection-lifecycle/)


## Evidências da implementação

A alteração foi feita na branch de trabalho já aberta, `fix/database-concurrency`. O nome de branch usado em solicitações anteriores era `adapting-to-cloudfare`. As alterações locais encontradas no início foram preservadas.

- A suíte final de backend passou com 262 testes, incluindo o bloqueio de áudio duplicado. Foram emitidos oito avisos de depreciação de dependências. Uma rodada anterior atravessou a suspensão da máquina, por isso seu tempo total foi descartado para comparações.
- A suíte de frontend passou com 51 testes, incluindo cadastro de chave pelo formulário, limpeza do campo e ausência da chave no armazenamento do navegador.
- Um PostgreSQL UTF-8 descartável executou as migrations até a revisão 005. Os testes de disputa por capacidade passaram com 1, 5, 10, 50, 100 e 150 threads, clientes independentes e duas chaves fictícias. A cota efetiva de teste era oito chamadas. Em 150 participantes, oito foram admitidos e o restante recebeu indisponibilidade controlada. Não houve ultrapassagem do limite nem reservas pendentes ao final. A última rodada PostgreSQL levou 7,42 segundos para os seis cenários, com 2,42 segundos no cenário de 150.
- No workerd local, com Hyperdrive local e PostgreSQL descartável, um turno com Groq pessoal simulado passou pela moderação de entrada, geração, moderação de saída e persistência. Cadastro, AES-GCM, leitura autenticada, verificação, início PKCE e desconexão também passaram nesse runtime. A rodada final validou ainda o bloqueio persistente de síntese e o retorno controlado ao texto quando a voz elegível está indisponível. A troca de código completa foi testada com respostas HTTP simuladas na suíte CPython.
- O Chrome headless verificou o convite, formulário protegido, dispensa persistente e saída e retorno da autorização simulada nas larguras de 360, 390, 768 e 1.280 pixels. As verificações de layout foram automatizadas. Safari/iOS, Android real e autorização OpenRouter real continuam pendentes.
- O build Vite para Cloudflare passou. O dry-run final do Wrangler 4.168.0 passou e registrou 31.893,39 KiB sem compressão e 8.128,24 KiB gzip na cópia descartável com serviços simulados. O pacote com os endereços reais havia passado com 31.892,15 KiB sem compressão antes do bloqueio final de áudio. O tamanho do frontend final foi 372,78 kB de JavaScript e 66,78 kB de CSS antes de compressão. A Cloudflare documenta atualmente 64 MiB sem compressão nos dois planos. [Alteração do limite](https://developers.cloudflare.com/changelog/post/2026-09-04-increased-worker-size-limit/)

No benchmark local de uma reserva sem API externa, a mediana foi 0,004 ms com o gerenciador desativado e 21,838 ms com duas transações PostgreSQL. O p95 foi 0,005 ms e 123,228 ms, respectivamente, com outras verificações locais concorrentes. Esse é o custo medido de consistência e controle distribuído. Uma chamada com reserva acrescenta duas transações curtas. Há também uma leitura das credenciais por requisição e uma leitura das métricas quando é necessário selecionar entre recursos compartilhados. O resultado não demonstra redução da latência de conversação ou de CPU em produção.

O texto enviado ao provedor e os limites de saída das conversas foram preservados. Não foi medido ganho de tokens por resposta. A economia esperada vem de bloquear trabalho duplicado, tentativas sobre recursos indisponíveis e requisições acima da capacidade. Provedores pessoais acrescentam capacidade própria elegível. Nenhum número de conversas simultâneas reais pode ser deduzido dos 150 participantes do teste de reserva.

A instrumentação existente continua amostrada e desligada por padrão. O gerenciador guarda contadores agregados por grupo, modelo e identificação da chave, latência suavizada, tokens reportados, caracteres, status e bloqueio temporário. A amostragem existente registra provedor, finalidade, tokens e bytes sem conteúdo da conversa. A comparação de CPU requer os gráficos nativos do Workers. Os contadores não substituem os painéis de faturamento, os limites remotos ou uma auditoria das permissões da conta.

A geração de turnos usa o mecanismo persistente existente de idempotência e controle de versão. Transcrição e síntese agora também possuem exclusão persistente durante a operação, por conversa e mensagem/revisão, respectivamente. Uma operação interrompida libera o bloqueio por expiração. A reprodução concluída aproveita o cache limitado já existente no navegador. Uma repetição posterior à perda da resposta pode exigir nova transcrição ou síntese. O servidor não guarda uma cópia permanente do áudio nem promete execução única após falhas de rede com resultado desconhecido.

Os arquivos novos são `backend/app/services/ai_resources.py`, `backend/app/views/ai_settings.py`, `backend/migrations/versions/005_ai_resources.py`, `backend/tests/test_ai_resources.py`, `frontend/src/components/PersonalAI.tsx` e este guia. Foram modificados `.env.example`, os arquivos de configuração, rotas, modelos e serviços de IA envolvidos, `App.tsx`, `types.ts`, `api.ts`, `styles.css`, `HomeView.tsx` e o teste existente de autenticação para cobrir a seção de configurações. A relação exata pode ser conferida no diff local.

A lista de modelos gratuitos e as variáveis de habilitação devem ser configuradas antes da publicação. Os padrões bloqueiam as modalidades cuja elegibilidade e gratuidade não foram confirmadas. O gerenciador não ativa planos ou faturamento. Credenciais pessoais podem pertencer a contas pagas, conforme solicitado, e o custo dessas contas segue as condições de seus titulares. A garantia de gratuidade institucional exige confirmar o plano e a ausência de recarga ou cobranças automáticas em cada painel.


### Arquivos da alteração

- `.env.example`
- `backend/app/config.py`
- `backend/app/main.py`
- `backend/app/models.py`
- `backend/app/services/ai_resources.py`
- `backend/app/services/providers.py`
- `backend/app/services/safety.py`
- `backend/app/services/speechify.py`
- `backend/app/services/voice.py`
- `backend/app/views/ai_settings.py`
- `backend/app/views/characters.py`
- `backend/app/views/conversations.py`
- `backend/app/views/voice.py`
- `backend/migrations/versions/005_ai_resources.py`
- `backend/tests/test_ai_resources.py`
- `frontend/src/App.tsx`
- `frontend/src/components/PersonalAI.tsx`
- `frontend/src/models/types.ts`
- `frontend/src/services/api.ts`
- `frontend/src/styles.css`
- `frontend/src/views/AuthView.test.tsx`
- `frontend/src/views/HomeView.tsx`
- `docs/ia-pessoal.md`

As modificações de App.tsx e do teste de autenticação incorporam as mudanças locais que já existiam no começo da tarefa. Os arquivos não rastreados package-lock.json, uv.lock e teste-carga.js encontrados anteriormente ficaram fora desta implementação.


## Revisão da memória de inicialização em 6 de dezembro de 2026

O código obtido pela API de leitura da Cloudflare para a versão publicada foi comparado aos arquivos rastreados de HEAD. Os 29 módulos Python obtidos coincidiram. A avaliação das alterações de IA utilizou também a árvore local ainda não publicada. As variáveis dos testes eram fictícias.

No workerd local, a capacidade do heap WebAssembly após os imports foi aproximadamente 90 MiB na referência publicada e na adaptação anterior de IA. Com os imports opcionais adiados, caiu para aproximadamente 75 MiB. Essa medida é a capacidade do heap Pyodide, lida por uma instrumentação exclusiva da cópia de teste. Ela não representa o RSS do processo nem a memória total contabilizada na validação remota.

Authlib, suas dependências de criptografia, a validação de e-mail e a inspeção não WAV de áudio agora são carregadas quando usadas. O hook de entropia da SDK continua sendo executado antes das importações Rust, tanto para OAuth quanto para AES-GCM. Os imports principais de FastAPI, SQLAlchemy e das rotas continuam no snapshot. O DUMMY_HASH já era constante, sem cálculo Argon2 durante o startup.

A primeira utilização conjunta de autenticação e Argon2 no script monolítico elevou a capacidade do heap a aproximadamente 139 MiB. Um Durable Object na mesma definição de Worker não proporciona isolamento do grafo de imports desse script. O código agora prepara o script privado marai-password-kdf com somente workers e app.passwords. O binding PASSWORD_KDF da API aponta para esse script separado. A classe legada da API permanece exportada e seu namespace antigo não é excluído. O KDF não persiste senhas ou hashes em seu armazenamento. As contas, os hashes e as sessões continuam no PostgreSQL existente.

No teste de dois scripts no Wrangler local, o primeiro uso de AES-GCM, construção do cliente OAuth, validação de e-mail e leitura de áudio manteve o heap da API em aproximadamente 90 MiB. O script separado de KDF alcançou aproximadamente 91 MiB após gerar e verificar hashes com os parâmetros existentes. O teste confirmou a rejeição de uma senha incorreta. A suíte final do backend passou em 263 testes.

Antes de publicar a API atualizada, o responsável deverá publicar o Worker privado usando wrangler-password.jsonc, no mesmo plano Workers Free e na mesma conta. Ele não precisa de Secrets, domínio, rotas públicas ou banco externo. O comando já está incluído no procedimento acima. workers.dev e URLs de preview ficam desabilitados nesse script. Não há migration Alembic adicional nesta revisão. A declaração new_sqlite_classes refere-se ao namespace do novo Durable Object, criado somente quando o responsável publicar sua configuração.

A validação remota que emite Python startup exceeded memory limits não foi executada, pois esta tarefa não autoriza publicação. O runtime local inicializou e executou as funcionalidades exercitadas, mas esses resultados não garantem a aceitação remota nem a ausência de limites de CPU em condições reais. Os limites gratuitos continuam sendo agregados por conta. [Snapshots Python](https://developers.cloudflare.com/workers/languages/python/how-python-workers-work/) · [Limites Workers](https://developers.cloudflare.com/workers/platform/limits/) · [Durable Objects no Free](https://developers.cloudflare.com/durable-objects/platform/pricing/)


## Autenticação por e-mail

O acesso ao Marai utiliza cadastro e login por e-mail e senha. As rotas de login Google, o middleware de sessão OAuth e suas configurações foram removidos. O OpenRouter continua usando seu fluxo próprio de autorização para conectar a IA pessoal, e a integração Gemini permanece disponível.

Contas existentes sem senha podem utilizar Esqueci minha senha para receber um código no e-mail cadastrado e definir uma senha. A confirmação exige o código temporário de uso único, mantém a identidade da conta e revoga sessões anteriores. A revisão Alembic 006 remove somente a antiga coluna google_sub. Ela deve ser aplicada pelo responsável após backup. A reversão da estrutura não recupera os identificadores externos removidos. Os comandos deste guia que fixavam a revisão 005 devem usar a revisão 006 para esta versão.

As configurações GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REDIRECT_URI e OAUTH_STATE_SECRET deixaram de ser lidas pela aplicação. Os Secrets antigos podem ser excluídos manualmente do dashboard. O cliente de login Google Cloud também pode ser revogado manualmente se não for utilizado por outra aplicação.


### Validação das chaves pessoais

A conexão de chaves pessoais Gemini, Groq e Speechify fica disponível ao preencher o campo protegido. O backend verifica a credencial no provedor, cifra o valor antes de salvar e revalida a sessão. Falhas de validação mantêm a chave somente no campo em memória para correção ou nova tentativa. As antigas variáveis PERSONAL_GEMINI_ENABLED e PERSONAL_SPEECHIFY_ENABLED foram removidas. As verificações de conta compartilhada continuam usando suas configurações próprias.


## Atualizações do editor e das conexões

A personalização aleatória altera aparência e personalidade e preserva nome, voz, idioma, nível e cenário escolhidos. Novos personagens começam com nome vazio e exigem uma seleção explícita de voz para sair da seção de gênero e voz. Os padrões feminino e masculino são aplicados somente nessa configuração inicial. Depois de avançar, mudanças de voz preservam os traços personalizados.

Provedores conectados exibem verificação em verde e desconexão em branco, com confirmação. O formulário de chave reaparece depois da desconexão. Além do aviso fixo, uma sugestão opcional aparece ao entrar com uma conta sem IA pessoal conectada, quando a funcionalidade está disponível. Ela pode ser fechada para continuar usando o Marai.
