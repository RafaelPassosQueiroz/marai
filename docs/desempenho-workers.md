# Desempenho da conversação no Workers Free

A interação da interface agora consulta uma janela recente do histórico, reserva a geração no PostgreSQL e transmite os fragmentos de voz do Speechify à medida que chegam. A validação no Wrangler e o teste da migração usaram PostgreSQL descartável. O benchmark comparativo usou CPython e SQLite locais. Todas as chamadas aos provedores foram simuladas.

## Referência e resultados

O benchmark usa a revisão inicial da branch, `3917244`, e o código atualizado. Ele executa as mesmas rotas HTTP em CPython local com SQLite descartável e 12 amostras por tamanho de histórico. Os históricos de 100 e 1.000 mensagens têm memória acumulada. A versão atual recebe as aprovações que existiriam em conversas já usadas sob sua política. A primeira interação em processo recém-iniciado exercita uma aprovação legada separadamente.

Os provedores são simulados com os mesmos atrasos programados para as duas versões: 35 ms por moderação, 70 ms pela resposta e 80 ms pela transcrição. A síntese simulada leva 80 ms no fluxo convencional e distribui o áudio e a conclusão em dois intervalos de 40 ms no fluxo incremental. Cada linha registra tempo real decorrido nesse ambiente. O primeiro fragmento é o primeiro corpo de áudio enviado pelo ASGI. O pico de alocações Python é medido com `tracemalloc` em uma iteração separada. O tempo de CPU é a média de CPU do processo para a interação completa, incluindo as duas rotas, com resolução do relógio local.

| Mensagens | CPU média (ms) | Tempo total p50 (ms) | Tempo total p95 (ms) | Primeiro fragmento p50 (ms) | Primeiro fragmento p95 (ms) | Pico Python (KiB) | JSON do turno (bytes) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10 | 144,5 → 58,6 | 475,2 → 324,1 | 493,4 → 336,0 | 474,1 → 272,9 | 492,4 → 285,1 | 223 → 244 | 3.331 → 1.232 |
| 100 | 181,0 → 67,7 | 546,8 → 327,9 | 603,8 → 342,3 | 545,9 → 275,0 | 602,9 → 292,4 | 371 → 250 | 22.910 → 1.238 |
| 1.000 | 214,8 → 54,7 | 580,0 → 323,8 | 635,4 → 339,0 | 579,2 → 272,3 | 634,5 → 288,4 | 2381 → 246 | 218.664 → 1.244 |

Uma amostra da janela de 1.000 mensagens discrimina as seguintes etapas. Os tempos dos provedores incluem a espera sintética e variam com a resolução de timers do Windows.

| Etapa (ms) | Antes | Depois |
| --- | ---: | ---: |
| Consulta de autenticação | 0,40 | 0,36 |
| Execução das consultas SQL somadas | 3,72 | 5,38 |
| Moderação da entrada | 43,31 | 36,50 |
| Moderação do perfil | 43,94 | — |
| Moderação da memória | 37,47 | — |
| Geração integral | 73,52 | 76,47 |
| Moderação da saída | 43,47 | 46,21 |
| Verificação independente na rota de voz | 38,91 | — |
| Da consulta ao Speechify ao primeiro corpo de áudio | 95,94 | 47,05 |

Com 1.000 mensagens, a redução da mediana até o primeiro fragmento foi de **53,0%** e a do p95 foi de **54,6%**. O tempo total da interação caiu **44,2%** mesmo continuando a receber o final do áudio. Os picos de memória nas conversas extensas caíram junto com a quantidade de objetos ORM e com o tamanho do JSON. O caso curto teve aumento de alocações rastreadas de **9,5%**, que inclui o leitor incremental.

| Escopo | Antes | Depois |
| --- | ---: | ---: |
| Chamadas externas, histórico curto consolidado | 6 | 4 |
| Chamadas externas, histórico extenso consolidado | 7 | 4 |
| Chamadas externas, uma interação de voz com histórico curto | 7 | 5 |
| Instruções e mensagens enviadas à IA, histórico curto | 20.070 bytes | 12.896 bytes |
| Instruções e mensagens enviadas à IA, histórico extenso | 24.355 bytes | 13.968 bytes |
| Corpo de voz para o mesmo áudio sintético | 21.505 bytes | 21.475 bytes |
| Consultas SQL por interação de texto com voz | 12 | 10 |
| Consultas SQL com transcrição | 14 | 12 |
| Checkouts para uma interação de texto com voz | 3 | 3 |

A voz incremental mantém Base64 por fragmento porque esse é o transporte do Speechify com marcações. A economia principal está em deixar de decodificar e recodificar o áudio no Worker, em começar a reprodução antes da conclusão e em reutilizar o áudio completo no navegador. Os bytes do áudio enviado ao Whisper permaneceram iguais no benchmark. A gravação sintética de 64.044 bytes passou de 96,4 ms para 126,6 ms em uma amostra simulada de tempo na rota de transcrição. A transferência via multipart continua usando o mesmo formato e a mesma configuração de captura.

Na primeira interação após a importação, o tempo até o primeiro fragmento foi de 552,3 ms para 420,9 ms e a soma de chamadas externas foi de 6 para 5 porque a personalidade legada ainda precisou ser aprovada. O perfil de CPU local identificou carregamento repetido de certificados HTTP, hidratação ORM, expressões regulares e serialização do histórico. O perfil da versão atual mostrou menor tempo em carregamento de certificados e a serialização integral saiu da rota usada pela interface. A comparação por função é indicativa porque o perfil tem somente uma interação e o relógio local arredonda amostras curtas. O transporte JavaScript de HTTP do Pyodide tem comportamento próprio para TLS.

Para repetir a medição no Windows com o Python do projeto, use o mesmo programa nas duas versões. O argumento opcional aponta para o diretório `backend` de uma cópia local da versão de referência. A execução define credenciais sintéticas e intercepta todas as chamadas de provedores.

```powershell
& .\.venv\Scripts\python.exe -B backend/tests/benchmark_conversation.py C:\copia-da-referencia\backend --profile
& .\.venv\Scripts\python.exe -B backend/tests/benchmark_conversation.py --profile
```

## Gargalos e alterações

| Gargalo e evidência | Alteração |
| --- | --- |
| A rota de interação hidratava o relacionamento completo e recarregava a conversa após o commit. Com 1.000 mensagens, serializava 218.664 bytes em cada resposta. | O frontend recebe a página recente de até 40 mensagens, aplica mudanças por ID e revisão e carrega páginas anteriores na transcrição. Consultas de geração usam um recorte limitado pela sequência. As rotas sem os parâmetros novos conservam o contrato integral para clientes antigos. |
| A personalidade era reanalisada em cada turno. A voz repetia a moderação da saída sem o contexto usado no primeiro julgamento. | A aprovação de personalidade é vinculada ao personagem, ao conteúdo canônico e à política efetiva. Na saída, o mesmo pedido obtém dois julgamentos explícitos. Um usa o contexto da conversa e outro avalia a fala isolada. A aprovação ou recusa da fala é vinculada ao ID, à revisão, ao conteúdo e à política. Dados antigos ou modificados passam pela verificação correspondente. |
| A memória já aprovada era reavaliada a cada turno. O resumo podia adicionar chamadas ao caminho crítico. | O cursor e o conteúdo aprovado são selados em conjunto. Pouco antes do limite, o Worker tenta compactar a memória com `waitUntil`. A gravação exige a mesma versão e cursor, sem geração concorrente. No caminho síncrono, lotes limitados retomam pelo cursor persistido quando a tarefa posterior não termina. O filtro mantém as mensagens bloqueadas fora do resumo. |
| Transações ficavam abertas durante as chamadas à IA e à voz. A duplicação entre isolates só era detectada ao persistir o resultado. | Uma reserva no PostgreSQL é confirmada antes da geração e a conexão é liberada. O commit final revalida a reserva, a versão, o proprietário e a sessão. O ID persistido permite receber o resultado concluído em outra tentativa. A reserva também tem expiração para recuperação após interrupções. Transcrição, voz e validação da personalidade liberam a conexão antes de esperar o provedor. |
| O Speechify era aguardado até o fim antes da entrega de voz. | O Worker encaminha NDJSON com áudio e tempos absolutos. O navegador começa com pelo menos 300 ms de áudio no MediaSource e marcações suficientes para o início da revelação. O texto acompanha o relógio do áudio. Se o MediaSource não funcionar, a mesma transmissão é aproveitada para montar um Blob. Uma falha definitiva libera a leitura do texto. |
| Repetir uma fala após ouvir outra podia gerar uma nova síntese. | O navegador conserva até três áudios concluídos, limitados a 8 MiB no total por conversa aberta. A chave inclui conteúdo, ID, revisão, voz, idioma, nível e versão da configuração e da política. Os Object URLs são revogados no descarte. |
| O Worker copiava o upload para um segundo buffer Python antes de enviar ao Groq. | A transcrição valida os metadados no arquivo do multipart e usa o mesmo arquivo para o envio. O tamanho, o tempo, os formatos aceitos e a detecção de ausência de fala conservam seus limites. A adaptação ASGI e o transporte Fetch ainda têm buffers próprios. |
| Clientes HTTP e normalizações eram reconstruídos em chamadas consecutivas. A espera automática podia ultrapassar o prazo de uma interação. | As chamadas de texto reutilizam o cliente HTTP da requisição. Os filtros locais mantêm suas variantes e limites e fazem menos passagens. O middleware ASGI escreve os cabeçalhos diretamente. O frontend limita tentativas, aplica backoff, respeita `Retry-After`, cancela solicitações obsoletas e evita renderizar os avatares estáticos a cada atualização da fala. |

Antes, a sequência comum era sessão, histórico completo, moderação da entrada, moderação do perfil, revisão da memória quando presente, geração, moderação da resposta, commit, serialização integral, moderação para voz e síntese acumulada.

Agora, a sessão autoriza uma consulta paginada e uma reserva curta. Depois da liberação da conexão, a entrada é moderada e as aprovações compatíveis são conferidas. Verificações legadas independentes de perfil e memória podem ocorrer em paralelo. A geração só começa após a aprovação. Após a dupla decisão de saída e um commit condicionado, o navegador aplica o delta e o Speechify transmite o áudio aprovado. Os controles de pausa, continuação e reinício usam o mesmo elemento de áudio.

O índice único já existente `(conversation_id, sequence)` atende às consultas por sequência. No PostgreSQL descartável, `EXPLAIN (ANALYZE, BUFFERS)` retornou 1.000 linhas para o histórico integral, 42 para a janela da geração e 41 para a página com sentinela. Os tempos de execução foram 0,161 ms, 0,031 ms e 0,031 ms em uma execução local. A reserva e a revalidação adicionam trabalho pontual de escrita, com menos consultas totais no cenário medido. O `NullPool` continua isolando sockets por contexto de requisição e o Hyperdrive gerencia o pool de origem. [Ciclo de conexões do Hyperdrive](https://developers.cloudflare.com/hyperdrive/concepts/connection-lifecycle/)

## Provedores e prazos

O Gemini configurado continua como primeira opção. Geração, moderação e resumo podem escolher separadamente ordem e modelos pelas variáveis de [.env.example](../.env.example). O fallback continua restrito a Gemini e Groq. Cada fase tem limites de saída. A geração comum dispõe de 768 tokens de saída no Gemini e 1.280 tokens de conclusão no Groq. A moderação dispõe de 256 e 768, respectivamente. O resumo mantém o espaço para preservar a memória. O Gemini Flash-Lite usa o esforço mínimo documentado para a classificação e o GPT-OSS mantém esforço baixo. Respostas truncadas ou malformadas são tratadas como falhas. [Gemini Thinking](https://ai.google.dev/gemini-api/docs/thinking) · [Groq Reasoning](https://console.groq.com/docs/reasoning)

| Candidato | Informação pública | Evidência do Marai |
| --- | --- | --- |
| Gemini 3.5 Flash-Lite | Modelo configurado, com cotas associadas ao projeto Google. | Preservado como padrão. Chamadas e failover cobertos por testes simulados. |
| Groq GPT-OSS 120B | Aproximadamente 500 tokens/s publicados. | Fallback existente preservado e verificado com respostas simuladas. |
| Groq GPT-OSS 20B | Aproximadamente 1.000 tokens/s publicados. | Disponível para configuração por finalidade. A documentação do Groq lista os dois GPT-OSS na cota de 30 requisições por minuto e 1.000 por dia no nível gratuito padrão. |

As velocidades publicadas descrevem geração de tokens. Os valores não informam tempo até o primeiro token, latência em cada região ou adequação ao idioma e ao nível do Marai. A escolha de modelo continua dependente de uma avaliação com corpus sintético revisado por idioma, nível e personalidade e com cada finalidade medida separadamente. Os tokens de uma API real são contabilizados quando o provedor devolve metadados de uso. No benchmark, os metadados são fixtures. O volume comparável é o tamanho dos corpos enviados, medido em bytes. [Gemini pricing](https://ai.google.dev/gemini-api/docs/pricing) · [Groq GPT-OSS 120B](https://console.groq.com/docs/model/openai/gpt-oss-120b) · [Groq GPT-OSS 20B](https://console.groq.com/docs/model/openai/gpt-oss-20b) · [Cotas do Groq](https://console.groq.com/docs/rate-limits)

O limite antigo de 55 s continua como teto por tentativa de texto e a conexão tem teto de 8 s. O backend obriga a interação de texto a compartilhar 120 s por padrão. O frontend limita a interação inteira a 240 s, incluindo transcrição, geração, voz e esperas de recuperação. As operações continuam limitadas individualmente. O circuito é por provedor e modelo dentro do isolate. Cotas respeitam o prazo informado pelo provedor e uma única tentativa de recuperação reabre um circuito expirado. Esses prazos são proteções configuráveis baseadas no fluxo anterior. A distribuição de latência real dos provedores ainda precisa de medição em serviço.

## Verificações locais

- 236 testes de backend e 49 de frontend passaram. Incluem autenticação, cadastro, recuperação, Google OAuth, tradução, conteúdo proibido, aprovações legadas e invalidadas, perda de sessão durante a geração, duplicatas, cancelamento, disputa com o resumo posterior, históricos longos, sincronização e falhas de transporte.
- As combinações dos sete idiomas e seis níveis foram testadas na construção do prompt, na seleção de voz e na velocidade. A naturalidade de respostas de modelos reais permanece uma avaliação separada.
- A migração de 003 para 004 preservou a sessão, o personagem, o resumo e as 1.000 mensagens sem reescrever os dados existentes.
- O build do Vite para Cloudflare e o empacotamento e a execução no Wrangler 4.168.0 local passaram. O pacote local relatou cerca de 29,7 MiB em módulos antes de compressão. A conexão usou Hyperdrive local apontado para PostgreSQL descartável.
- No Chrome com o Worker local, o início de reprodução ocorreu em 953 ms após o envio do texto, com o upstream ainda aberto. O MP3 era sintético e silencioso. O controle de reinício reutilizou o player. Com MediaSource desabilitado, o Chrome reproduziu o Blob construído a partir da mesma requisição. A transcrição WAV, o delta e o carregamento de páginas também foram verificados no mesmo ambiente. [Speechify streaming com marcações](https://docs.speechify.ai/build/api-reference/v1/audio/stream/with-timestamps) · [Media Source Extensions MPEG Audio](https://www.w3.org/TR/mse-byte-stream-format-mpeg-audio/)
- O Argon2id permanece com os mesmos parâmetros e o binding `PASSWORD_KDF`. Cadastro, login e redefinição já liberavam o banco antes do cálculo e revalidavam o estado quando necessário. A verificação sintética em CPython local teve mediana de 77,09 ms de tempo total e 250 ms de CPU somada entre núcleos, com 65.536 KiB, 3 iterações e 4 lanes. O custo da autenticação com senha é separado do custo de autenticar sessões durante a conversa.

## Diagnóstico e publicação posterior

A única alteração obrigatória de infraestrutura é a migração Alembic `004_conversation_performance` no PostgreSQL antes de publicar o código. Ela adiciona colunas anuláveis e usa os índices atuais. A configuração do Hyperdrive e os Secrets existentes continuam sendo usados. Os ajustes de provedor, prazos e amostragem são opcionais.

O Worker pode emitir um evento estruturado por requisição amostrada. Inclui rota sem IDs, status, correlação, tempos de etapas, contagens e bytes. Mantém mensagens, áudio, códigos, credenciais e exceções brutas fora dos eventos. A amostragem da aplicação fica desabilitada por padrão. O navegador registra as marcas `marai:interaction-start`, `marai:speech-first-fragment` e `marai:speech-playing` na aba Performance para medir a percepção do usuário.

Para uma janela de diagnóstico autorizada, mantenha o plano Free e habilite somente Workers Logs no ambiente avaliado. Um exemplo de configuração é a amostragem de 10% no Worker com `DIAGNOSTICS_SAMPLE_PERCENT` igual a 5. As amostragens são cumulativas. Mantenha `invocation_logs` e traces desabilitados para reduzir volume. Os logs Free estão sujeitos ao limite compartilhado de 0,5 GB por dia e retenção de sete dias desde 1 de dezembro de 2026. Use Workers Logs, pois Log Explorer tem cobrança própria. [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/) · [Preços de Observability](https://developers.cloudflare.com/observability/pricing/) · [Preços do Hyperdrive](https://developers.cloudflare.com/hyperdrive/platform/pricing/)

```jsonc
"observability": {
  "enabled": true,
  "head_sampling_rate": 0.10,
  "logs": { "enabled": true, "invocation_logs": false },
  "traces": { "enabled": false }
}
```

1. Consolide as métricas atuais da versão em produção pelo dashboard, incluindo CPU, wall time, p50, p95 e incidência de `exceededCpu`. Use períodos equivalentes, rotas separadas e tráfego normal.
2. Após autorização de publicação, aplique a migração e implante a versão candidata no plano Free. Compare as métricas nativas por rota. O relógio da aplicação mede latência de etapas e pode avançar apenas em pontos de I/O no Worker. O limite nominal de 10 ms usa CPU nativa. [Limites dos Workers](https://developers.cloudflare.com/workers/platform/limits/) · [Profiling da Cloudflare](https://developers.cloudflare.com/workers/observability/dev-tools/cpu-usage/)
3. Confira as marcas do navegador, as chamadas de provedores por interação, o p95 de voz por região e a frequência de reconexão. Diferencie primeiro acesso e uso subsequente. Compare o mesmo período de uso com cotas disponíveis e os mesmos modelos.
4. Avalie Smart Placement separadamente, em duas configurações autorizadas, fixando versão, provedor e carga. Compare o ganho nas consultas com o tempo adicional de encaminhamento do usuário e a latência dos serviços externos. A configuração atual não foi alterada. [Smart Placement](https://developers.cloudflare.com/workers/configuration/placement/)
5. Ao concluir a medição, desative a amostragem de diagnóstico e use os indicadores nativos de excesso de CPU e latência para acompanhar o tráfego normal.

A validação local demonstra a redução de trabalho e a reprodução incremental. O inspetor V8 do Wrangler não abriu conexão no teste local. Os resultados de profiling vêm do CPython. A taxa de erro `exceededCpu`, o teto de CPU em produção, o objetivo de fala em 2 a 4 segundos e a comparação de latência e qualidade entre modelos reais dependem de métricas e APIs reais. A deduplicação persistente cobre geração e commit do turno. As repetições de voz são reduzidas pelo cache privado do navegador e pelo controle de requisições simultâneas no isolate. Uma reconexão de áudio que chegue a outro isolate ainda pode repetir a síntese ou a transcrição. Centralizar esse caso exigiria guardar resultados de áudio ou texto e acrescentar operações no PostgreSQL. As cotas atuais devem ser preservadas com o controle leve até que as métricas demonstrem que esse custo compensa.

## Arquivos

| Área | Arquivos |
| --- | --- |
| Configuração, medição e sessão | [.env.example](../.env.example), [config.py](../backend/app/config.py), [main.py](../backend/app/main.py), [diagnostics.py](../backend/app/diagnostics.py), [database.py](../backend/app/database.py), [security.py](../backend/app/security.py) |
| Armazenamento e fluxo do turno | [models.py](../backend/app/models.py), [repositories.py](../backend/app/repositories.py), [conversation.py](../backend/app/viewmodels/conversation.py), [conversations.py](../backend/app/views/conversations.py), [004_conversation_performance.py](../backend/migrations/versions/004_conversation_performance.py) |
| Moderação, modelos e áudio | [providers.py](../backend/app/services/providers.py), [safety.py](../backend/app/services/safety.py), [dialogue.py](../backend/app/services/dialogue.py), [characters.py](../backend/app/views/characters.py), [speechify.py](../backend/app/services/speechify.py), [voice.py](../backend/app/services/voice.py), [voice.py](../backend/app/views/voice.py) |
| Interface | [types.ts](../frontend/src/models/types.ts), [api.ts](../frontend/src/services/api.ts), [reveal.ts](../frontend/src/services/reveal.ts), [speechStream.ts](../frontend/src/services/speechStream.ts), [useAppViewModel.ts](../frontend/src/viewmodels/useAppViewModel.ts), [useConversationViewModel.ts](../frontend/src/viewmodels/useConversationViewModel.ts), [ConversationView.tsx](../frontend/src/views/ConversationView.tsx), [TranscriptPanel.tsx](../frontend/src/components/TranscriptPanel.tsx) |
| Testes e benchmark | [conftest.py](../backend/tests/conftest.py), [test_flows.py](../backend/tests/test_flows.py), [test_providers.py](../backend/tests/test_providers.py), [test_conversation_performance.py](../backend/tests/test_conversation_performance.py), [benchmark_conversation.py](../backend/tests/benchmark_conversation.py), [speechStream.test.ts](../frontend/src/services/speechStream.test.ts), [useConversationViewModel.test.tsx](../frontend/src/viewmodels/useConversationViewModel.test.tsx) |
