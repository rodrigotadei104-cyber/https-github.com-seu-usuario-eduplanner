# Planejamento de cursos com vários instrutores e conexão com IA

Atualizado em 03/12/2026. Base local: `7789f4111c18a3845a17396c18730cd2e660fe22`.
Branch de preparação: `codex/multi-instructor-proposals`.

## Escopo confirmado com Rodrigo

- Nova integração própria do EduPlanner, independente da conexão do Alfred.
- Uso pretendido tanto no ChatGPT quanto no Claude. O plano informado do ChatGPT é Plus.
- Permitir um ou vários instrutores escolhidos; Giovanna e Diniz eram exemplos.
- Distribuir a carga total de uma única turma entre os instrutores: um curso de 40h continua tendo 40h no total.
- **Definir os instrutores permitidos de cada disciplina antes de gerar a sugestão.**
- Mostrar a proposta, permitir ajustes e lançar a turma e todas as aulas depois da aprovação específica.
- Preservar os fluxos existentes e validar antes de publicar.

## Situação desta preparação

Implementação local preparada: cálculo para vários instrutores, API, MCP com cinco ferramentas, autenticação da conexão, propostas persistidas, página de aprovação e criação atômica. A integração permanece desabilitada por padrão. Não foi publicada nem configurada em produção.

O módulo de cálculo recebe curso, disciplinas, período de busca, agendas completas dos instrutores, ocupações da sala, datas excluídas e a relação explícita de instrutores permitidos por disciplina. O cálculo não depende de IA. O serviço consulta a base sob as permissões do usuário.

O planejador existente de um instrutor mantém seu comportamento. Seu parser foi extraído para um módulo compartilhado, com regressões verificadas. A migração nova existe somente como arquivo local. Supabase, Vercel e o endpoint do Alfred não foram alterados externamente.

O guia de ativação está em [MCP_PLANEJAMENTO_ATIVACAO.md](MCP_PLANEJAMENTO_ATIVACAO.md).

## Comportamento do cálculo local

1. Validar que a soma das disciplinas corresponde à carga do catálogo, em minutos inteiros, com hora de 50 ou 60 minutos.
2. Exigir instrutores distintos da mesma unidade e uma relação explícita e não vazia de permitidos para cada disciplina. Dados ausentes não significam liberdade para atribuir.
3. Considerar os turnos completos livres, respeitando pausas, férias, feriados, bloqueios, compromissos e sala. Um compromisso em parte de um turno impede sugerir sua sobra.
4. Percorrer as disciplinas na ordem do catálogo. Não avançar para a próxima enquanto a atual estiver incompleta.
5. Usar os períodos livres em ordem cronológica. Dentro de um turno originalmente livre, as disciplinas podem continuar em sequência e o último período pode ser parcial para fechar a carga exata.
6. Cada aula tem um `instrutorId`. A turma tem uma única sequência temporal, sem aulas simultâneas mesmo com pessoas diferentes.
7. Em empates de início, preferir maior extensão do turno; em empate também de extensão, preferir quem recebeu menos minutos e depois o identificador, para resultado reproduzível.
8. Informar minutos por instrutor, inclusive zero. Não prometer divisão igual nem participação de todos: uma pessoa permitida pode não ser necessária ou não ter disponibilidade útil.
9. Informar a carga faltante quando o período não comporta o curso. A proposta incompleta não pode ser gravada pelo fluxo futuro.
10. Validar também propostas editadas, incluindo sequência das disciplinas, carga, atribuição permitida e sobreposição da turma.

O objetivo recomendado é aproveitar períodos cronologicamente próximos. Distribuição igualitária, quotas mínimas ou máximas por pessoa e a obrigação de usar todos os selecionados não foram solicitadas; podem mudar o resultado e precisam ser regras explícitas se forem acrescentadas.

## Arquitetura e critérios da entrega

### 1. Seleção das disciplinas e instrutores permitidos

Exibir as disciplinas reais do curso e permitir selecionar uma ou várias pessoas por disciplina antes da sugestão. A lista inicial deve exigir confirmação do usuário; a IA não deduz habilitação pelo nome ou pela agenda.

A primeira versão guarda essa relação explicitamente na proposta; as ferramentas instruem o cliente a pedir a definição ao usuário antes de sugerir. A revisão exibe as escolhas novamente. Não há cadastro permanente de competências. Persistir habilitações para propostas futuras é uma evolução separada.

O início é sugerido a partir dos períodos encontrados. “Procurar a partir de” é apenas um limite de busca, com referência inicial no dia atual; não obriga o usuário a adivinhar a data de início do curso. O prazo final é uma restrição opcional. A consulta segue o limite existente de até 180 dias.

### 2. Serviço de propostas e gravação atômica

- Consulta de uma unidade autorizada, com instrutores ativos, dados completos do curso, disciplinas, agendas e sala.
- Proposta persistida no servidor com identificador, versão, autor, unidade, validade, restrições e aulas exatas.
- Sala e número da turma obrigatórios antes de apresentar a versão final para aprovação.
- Uma alteração em curso, disciplinas, pessoas, sala, horários ou restrições gera nova versão para aprovação.
- Nova operação atômica para vários instrutores. A RPC atual `criar_turma_planejada` aceita apenas um instrutor e não deve ser adaptada silenciosamente nem ser chamada várias vezes para compor um curso.
- Antes da gravação, reconferir permissões atuais, carga por disciplina, instrutores permitidos e ativos, sequência, rotina, férias, eventos, bloqueios, sala e aulas existentes, inclusive registros legados.
- Repetição da mesma execução deve retornar a mesma turma, sem duplicar aulas. Uma resposta perdida exige consultar o resultado da execução.
- Turma, aulas e auditoria na mesma transação. Falha em qualquer parte reverte toda a operação.
- Concorrência precisa ser protegida também contra os escritores antigos do sistema, que não usam bloqueio consultivo comum. Testar a estratégia de bloqueio e seu tempo de espera em ambiente isolado.
- Definir e verificar como os fluxos existentes apresentam o instrutor principal da turma e os instrutores de cada aula. O modelo atual da turma possui um único `instrutor_id`; não deixar esse campo sobrescrever as atribuições das aulas.

### 3. MCP e autenticação

Recomendação: uma camada de negócio comum e um adaptador MCP remoto por HTTPS, com ferramentas pequenas para consultar catálogo/pessoas, gerar proposta, consultar a versão, executar a proposta aprovada e consultar o resultado.

O backend atual na Vercel permite manter o serviço no mesmo projeto; o transporte MCP e suas dependências precisam ser verificados antes de implementar. Evitar criar uma segunda plataforma sem necessidade.

Usar autorização individual e revogável, vinculada ao usuário e à unidade, com permissões de consulta e criação verificadas no servidor. Não entregar credenciais administrativas ao cliente de IA nem pedir senhas ou tokens na conversa.

A análise dos tokens OAuth do Supabase mostrou que eles carregam as permissões comuns da sessão. A implementação adotou um servidor de autorização separado para o MCP, com authorization code, PKCE S256, retorno exato cadastrado, tokens opacos com hash no banco, rotação de refresh e revogação. A senha e o token de sessão do EduPlanner não são entregues ao modelo.

A sessão existente é validada pelo endpoint oficial de usuário do Supabase somente na página autenticada de consentimento/revisão. O serviço acessa o PostgreSQL com a identidade nova `eduplanner_planning_login`, sem privilégios administrativos e sem herança automática de papéis. Para consultas e criação, assume `authenticated` dentro da transação e aplica a identidade validada do usuário, preservando RLS e a conferência de perfil ativo/unidade. Cada autorização fica vinculada à unidade aprovada e ao recurso MCP.

Não é necessário habilitar o OAuth Server do Supabase, trocar a biblioteca de autenticação atual ou modificar o emissor dos tokens do aplicativo. A instalação exige a migração aditiva e uma credencial nova do serviço, descritas no guia de ativação.

As ferramentas devem oferecer somente as operações necessárias. Não disponibilizar SQL arbitrário, alteração de ambiente, exclusão ou administração do banco.

### 4. Aprovação verificável

A autorização para conectar uma IA não é aprovação de todas as futuras turmas.

Rodrigo aprovou o fluxo de confirmação por link na página autenticada do EduPlanner. A página apresenta a proposta exata e seu botão de criação, sem redigitação.

O MCP prepara propostas e consulta seus resultados. Não possui ferramenta de aprovação ou de criação de turma. A API de confirmação aceita a sessão do EduPlanner e a versão exata; um token da conexão MCP é recusado nessa API. Após confirmar no EduPlanner, o usuário pode pedir ao chat para consultar o resultado.

Conflito novo ou mudança que invalide a proposta impede gravação e exige revisão; não redistribuir aulas automaticamente depois da aprovação.

## Compatibilidade dos clientes: pendência de liberação

A documentação atual da OpenAI apresenta restrições por plano e workspace. Rodrigo informou Plus e enviou uma imagem do ChatGPT mostrando “Adicionar servidor MCP personalizado”. A opção de cadastro está confirmada para sua conta.

A presença do botão é apenas uma primeira verificação: ainda será necessário comprovar autenticação, descoberta das ferramentas e uso real na conta de Rodrigo. Não recomendar troca de assinatura sem essa verificação. O protocolo MCP foi validado localmente com o SDK oficial; isso não equivale a um teste da conta real do ChatGPT ou Claude.

O requisito de usar ChatGPT e Claude continua registrado. Não substituir unilateralmente um deles por outro produto ou por uma conversa dentro do EduPlanner.

O Claude documenta conectores MCP remotos; a disponibilidade e as permissões da conta efetivamente usada também devem ser testadas. O endpoint remoto precisa estar acessível por HTTPS às chamadas originadas na infraestrutura do cliente.

## Verificações

Executadas localmente nesta preparação:

- `node scripts/test_multi_instructor_course_planning.mjs`: instrutores 1/2/3/5/12; 80 combinações de carga e hora; atribuição permitida; sequência; contabilização independente por minuto; turma sem sobreposição; sala, pausas, férias, feriados, exclusões, dados inválidos e falta de capacidade.
- `node scripts/test_course_planning.mjs`: regressões do planejador atual.
- `node scripts/test_course_planning_service.mjs`: regressões do serviço atual com transporte simulado.
- `node scripts/test_instructor_planning.mjs`: regressões da disponibilidade atual.
- `node scripts/test_planning_integration.mjs`: HTTP real, SDK MCP oficial, PostgreSQL normal com RLS, OAuth/PKCE e proposta de 40h. Verificou criação com dois instrutores, permissões, troca de unidade, rejeição de identidade administrativa, replay, rotação/revogação, conflito após proposta, repetição, concorrência e rollback após falha no segundo instrutor. O Auth externo foi simulado e nenhuma conta de produção foi contatada.
- A fixture SQL executa também as regressões existentes de turma, reagendamento, rotina, pausas e criação com um instrutor antes de testar a equipe.
- Navegador: revisão da página real com banco descartável e login simulado, confirmação de 10 aulas, estado “Criada”, largura de celular e rolagem sob o `overflow-hidden` do HTML atual. Nenhum erro ou aviso foi capturado no console da primeira checagem. Fixture identificada como fictícia; não foi apresentada como prova de disponibilidade real.

- `node node_modules/typescript/bin/tsc --noEmit`: aprovado.
- `npm run build`: aprovado; permanecem os avisos de empacotamento sobre tamanho e imports mistos de módulos existentes. O módulo novo não está importado no aplicativo publicado.

Ainda exigidas antes de liberação:

- Teste completo do MCP autenticado em cada cliente efetivamente usado, incluindo negação/revogação de acesso e confirmação humana.
- Validação das propostas com uma consulta atual dos dados reais autorizados, sem criar turmas de teste em produção. Fixtures locais e dados históricos não comprovam a disponibilidade atual.
- Revisão da proposta pelo usuário antes da publicação; não apresentar um catálogo fictício como validação da agenda real.
- Regressões da abertura manual, calendário, alterações de turma, relatórios e exportações com instrutores diferentes nas aulas.
- Conferência das permissões e dos tipos de dados reais antes de instalar a migração no Supabase; o banco local reproduz a estrutura usada pelas regressões, não substitui essa conferência.
- Revisão de segurança do servidor de autorização e prova em HTTPS com os clientes reais antes de ampliar o acesso.

## Custos, implantação e reversão

O cálculo determinístico não precisa contratar uma API de IA. A conversa ocorre no cliente escolhido. Haverá uso de hospedagem, consultas e autenticação; estimar conforme arquitetura e volume antes de contratar serviços adicionais.

Implantação deve ser aditiva, com habilitação controlada, migração revisada e instruções de reversão. Desabilitar a função nova deve preservar turmas já criadas e todos os fluxos atuais. Reversão de uma versão não deve apagar dados.

Antes de push ou alterações de produção, seguir `DEPLOY_SAFETY_PROTOCOL.md`, conferir destino, autor e branch e obter o “sim” escrito para a publicação concreta. A preparação local não constitui esse consentimento.

## Referências oficiais consultadas em 03/12/2026

- [OpenAI — conexão de MCP personalizado e disponibilidade por plano](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt).
- [OpenAI — configuração atual do servidor MCP](https://developers.openai.com/api/docs/guides/custom-mcp-server).
- [Anthropic — conectores MCP remotos](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
- [MCP — autorização, destinatário do token e separação de recursos](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization).
- [MCP — ferramentas e confirmação pelo usuário](https://modelcontextprotocol.io/specification/2025-11-25/server/tools).
- [Supabase — autenticação MCP](https://supabase.com/docs/guides/auth/oauth-server/mcp-authentication).
- [Supabase — segurança de tokens OAuth e RLS](https://supabase.com/docs/guides/auth/oauth-server/token-security).
