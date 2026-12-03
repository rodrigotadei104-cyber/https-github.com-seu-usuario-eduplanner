# Ativação da conexão de planejamento do EduPlanner

Implementação publicada em 03/12/2026 no commit `91a701f`; primeiro deploy confirmado Ready. **Ativação e conexão dos clientes ainda em validação.**

## Entrega preparada

O chat consulta o catálogo, pede os instrutores permitidos por disciplina e gera a proposta. O usuário recebe um link para `/integracoes/planejamento?proposal=...`, revisa a versão exata e confirma com seu login no EduPlanner. A API reconfere a disponibilidade e grava turma, todas as aulas, auditoria e o resultado da proposta na mesma transação.

Uma falha retorna a operação inteira. A repetição da confirmação devolve o resultado existente. Se as fontes ou os conflitos invalidarem a proposta, é necessária uma nova sugestão e aprovação.

O cálculo atende um ou vários instrutores. As horas são o total do curso e não são multiplicadas pelo número de pessoas. Os períodos são sugeridos pela rotina/histórico, ou definidos explicitamente para a proposta; a revisão informa sua origem.

## Arquivos principais

- `utils/multiInstructorCoursePlanning.ts`: cálculo e validação de cargas, atribuições, sequência e disponibilidade.
- `utils/instructorPlanningData.ts`: parser compartilhado preservando o comportamento existente.
- `server/planning/`: serviço, persistência, OAuth, MCP e API autenticada.
- `api/planejamento-mcp.ts`: endpoint MCP.
- `api/planejamento-oauth.ts`: metadados, autorização, troca e revogação de tokens.
- `api/planejamento.ts`: consentimento, revisão, confirmação e revogação pelo usuário autenticado.
- `components/PlanningIntegrationApp.tsx`: página isolada com carregamento sob demanda.
- `supabase/migrations/20261203044144_planejamento_equipe_propostas.sql`: instalação aditiva.

## Separação de permissões

| Operação | Cliente de IA | Usuário no EduPlanner |
| --- | --- | --- |
| Buscar cursos/instrutores/disciplinas | `planning:read` | Permissões da conta |
| Gerar proposta | `planning:propose` | Define os permitidos antes da sugestão |
| Consultar proposta e resultado | `planning:read`, somente do próprio usuário/unidade | Somente do próprio usuário/unidade |
| Confirmar criação | Não existe ferramenta MCP para isso | Sessão válida, perfil admin/editor, versão exata |
| Revogar conexão | Pode revogar seu token no endpoint OAuth | Página “Minhas conexões” |

O MCP nunca recebe a sessão Supabase. Recebe tokens opacos exclusivos desse recurso, com validade de 10 minutos e refresh com rotação de até 30 dias. Somente hashes são armazenados. Reuso de código ou refresh já utilizado revoga a família correspondente quando identificável. A mudança da unidade ou inativação do usuário bloqueia o acesso.

As propostas expiram após uma hora. Dados de referência, restrições, salas e instrutores permitidos integram a versão revisada. Uma proposta não pode ser editada silenciosamente: mudanças geram outra proposta.

## Pré-requisitos para ambiente real

1. Conferir conta, remoto, autor, branch e commit conforme `DEPLOY_SAFETY_PROTOCOL.md`. Nenhum push nesta preparação.
2. Definir o ambiente para a prova em HTTPS. O teste local não comprova a instalação na Vercel nem as permissões atuais do PostgreSQL hospedado.
3. Conferir a estrutura e os privilégios reais, inclusive tabelas de cursos, disciplinas, turmas, aulas, eventos, usuários, rotinas, calendário e auditoria. O usuário que instala precisa poder criar a identidade nova e conceder o papel `authenticated` a ela.
4. Autorizar a migração aditiva e a configuração de novas credenciais. A autorização antiga para importar/publicar o Alfred não é autorização para mudar essa infraestrutura.
5. Cadastrar cada cliente OAuth com seus retornos exatos. Sem cadastro dinâmico, curingas ou acesso anônimo às ferramentas.

## Banco de dados

A migração cria a identidade `eduplanner_planning_login`, sem senha inicial, sem privilégios administrativos e com `NOINHERIT`. Cria um schema privado para clientes, consentimentos, autorizações, hashes de tokens e propostas, com RLS e acesso limitado ao backend. Cria a RPC `conferir_cronograma_equipe`, `SECURITY INVOKER`, sem alterar a RPC existente de um instrutor.

O perfil atual é conferido sob RLS em cada operação. A criação utiliza os bloqueios curtos necessários para também serializar escritores antigos de aulas, eventos e turmas que não utilizam o mesmo bloqueio consultivo. Em caso de contenção, a operação aborta em vez de deixar uma gravação parcial.

Instalar **somente a nova migração**, em transação explícita, depois da conferência. Não executar `db push` sobre o histórico legado deste projeto. Se a identidade ou o schema já existir, parar e conferir a origem; não sobrescrever.

Depois de instalar, configurar uma senha nova para a identidade e uma URL de conexão específica, preferencialmente pelo pooler transacional. `prepare:false` e o estado de usuário restrito à transação são requisitos do código. TLS com verificação de certificado é obrigatório no serviço publicado.

As senhas devem ser geradas e guardadas em canal seguro. Não colocar senha, sessão ou refresh token em commits, logs, conversa com IA ou parâmetros de ferramentas.

O SQL de conferência pós-instalação deve confirmar RLS em todas as cinco tabelas privadas, ausência de privilégios de schema para `anon` e `authenticated`, bloqueio de EXECUTE da RPC para `anon`, e atributos da nova identidade. Executar advisors após a alteração autorizada e comparar com a base anterior, distinguindo problemas preexistentes.

## Configuração da Vercel

| Variável | Uso |
| --- | --- |
| `EDUPLANNER_MCP_ENABLED` | Só o valor literal `true` habilita os handlers; inicialmente manter ausente ou desabilitado |
| `EDUPLANNER_MCP_ORIGIN` | Origem HTTPS canônica do ambiente, sem caminho ou query |
| `EDUPLANNER_MCP_DB_URL` | Credencial da identidade nova; não usar `postgres`, service role ou a conexão do Alfred |
| `EDUPLANNER_MCP_DB_CA` | Certificado raiz PEM obtido em Database Settings do Supabase, quando a cadeia não está nas autoridades padrão do Node.js; a verificação TLS permanece obrigatória |
| `VITE_SUPABASE_URL` | URL já usada pelo aplicativo para validar o login |
| `VITE_SUPABASE_ANON_KEY` | Chave pública já usada pelo aplicativo; nunca service role |

Se as variáveis públicas existentes não estiverem disponíveis ao runtime do backend, os aliases `EDUPLANNER_AUTH_URL` e `EDUPLANNER_AUTH_PUBLISHABLE_KEY` permitem fornecê-las sem alterar o aplicativo. O código recusa chave com prefixo `sb_secret_` e JWT cujo papel não seja `anon`.

Cadastrar somente variáveis novas, preservando os valores existentes. Sem configuração válida, os três endpoints novos retornam 404. A rota de revisão não adiciona uma nova aba ao aplicativo atual; ela é aberta pelo link da proposta e oferece acesso a “Minhas conexões”.

## Cadastro dos clientes OAuth

Criar registros diferentes em `eduplanner_planning_private.clients`, com:

- `id`: identificador do cliente apresentado na configuração do ChatGPT ou Claude;
- `name`: nome reconhecível na página de consentimento;
- `secret_hash`: SHA-256 hexadecimal do segredo do cliente, quando utilizado; a senha em si fica no gerenciador seguro/configuração do cliente;
- `redirect_uris`: array JSON somente com os retornos HTTPS exatos informados pelo cliente;
- `active`: permite desativar globalmente esse cliente.

O servidor aceita clientes públicos com PKCE S256 e clientes com segredo, via Basic ou formulário, também com PKCE S256. O cadastro só pode ser feito pelo responsável pela instalação; não há endpoint público de registro.

O endpoint MCP será a origem configurada seguida de `/api/planejamento-mcp`. Esse endereço não está disponível nesta preparação local.

### ChatGPT

Rodrigo confirmou por imagem que sua conta Plus exibe “Adicionar servidor MCP personalizado”. Em Plugins, usar essa opção, informar o endpoint e selecionar OAuth com as credenciais do cliente pré-cadastrado. Cadastrar o callback exato apresentado na configuração. Não deduzir um callback por tentativa e erro.

Conferir o consentimento, descobrir as cinco ferramentas e executar consultas reais. A opção no menu não comprova o funcionamento completo. A conta não foi conectada ainda.

### Claude

Em conectores personalizados, informar o endpoint remoto, escolher autenticação OAuth e “Use your own OAuth client”. Informar Client ID e Client Secret quando houver. A documentação atual informa o retorno `https://claude.ai/api/mcp/auth_callback`; confirmar a tela efetivamente utilizada antes do cadastro.

Conferir autorização, descoberta, consultas e proposta. A conta não foi conectada ainda.

## Prova antes da liberação

Executar em cada cliente: consulta de um curso real, esclarecimento de ambiguidades, consulta das disciplinas, definição explícita dos permitidos, geração, revisão e consulta de resultado. Verificar que o cliente não possui ferramenta de aprovação/criação.

A disponibilidade real deve ser validada com dados atuais e acesso autorizado, sem inserir turmas de teste na produção. A gravação de ponta a ponta foi comprovada somente no banco descartável local. A primeira criação no ambiente real deve corresponder a uma turma verdadeira aprovada por Rodrigo.

Conferir retorno após negar autorização, revogar conexão, expirar token e trocar unidade/perfil. Conferir também a apresentação das aulas com instrutores diferentes nos fluxos existentes: calendário, mapas, relatórios e turmas. O instrutor de referência da turma é o da primeira aula; cada aula mantém seu instrutor efetivo.

## Comandos de validação local

```text
node scripts/test_multi_instructor_course_planning.mjs
node scripts/test_course_planning.mjs
node scripts/test_course_planning_service.mjs
node scripts/test_instructor_planning.mjs
node scripts/test_planning_integration.mjs
node node_modules/typescript/bin/tsc --noEmit
npm run build
```

O teste de integração exige PostgreSQL local e o cluster descartável configurado em `.tmp/turma-change-postgres`. Ele recusa um cluster em execução e um banco de teste preexistente, valida RLS em PostgreSQL normal e encerra o cluster e remove o banco criado. Não lê `.env` nem se conecta a Supabase. O SDK MCP utilizado exige Node.js 20 ou superior; conferir o runtime do projeto antes da ativação.

Para inspecionar a interface de forma controlada, usar `node scripts/test_planning_integration.mjs --serve` depois do build. O runner informa uma URL local e uma URL de parada. Fazer POST na URL de parada para encerrar de forma limpa; isso também remove o banco descartável. A faixa da fixture identifica os dados fictícios.

## Reversão e manutenção

Desabilitar `EDUPLANNER_MCP_ENABLED` e desativar os clientes interrompe a integração. Preservar turmas e aulas já criadas, auditorias e o resultado das propostas. Não apagar dados como parte de rollback do aplicativo.

Monitorar volume/tempo das consultas e armazenamento de propostas e tokens. O serviço limita autorizações pendentes por cliente e propostas por usuário. Definir a retenção de registros expirados antes de operação contínua; não foi instalado cron nem exclusão automática de histórico.

O audit local encontrou 11 dependências antigas com alertas, nas mesmas versões do commit-base; nenhum dos oito pacotes adicionados para MCP consta nesse relatório. Correções dessas dependências exigem trabalho separado e regressões apropriadas, sem executar `npm audit fix` indiscriminadamente nesta entrega.

Os seis testes existentes do Alfred também passaram em execução local com acesso a localhost, sem alterar sua implementação.

## Referências oficiais

- [OpenAI: cadastro MCP e credenciais OAuth estáticas](https://developers.openai.com/api/docs/guides/custom-mcp-server).
- [Anthropic: conector remoto e cliente OAuth próprio](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
- [SDK MCP TypeScript oficial](https://github.com/modelcontextprotocol/typescript-sdk).
