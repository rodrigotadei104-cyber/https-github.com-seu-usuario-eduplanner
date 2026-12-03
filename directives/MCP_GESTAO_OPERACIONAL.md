# MCP de gestão operacional do EduPlanner

Atualizado em 03/12/2026. Estende a integração publicada em `91a701f` (guia: [MCP_PLANEJAMENTO_ATIVACAO.md](MCP_PLANEJAMENTO_ATIVACAO.md), escopo: [INTEGRACAO_PLANEJAMENTO_MULTIPLOS_INSTRUTORES.md](INTEGRACAO_PLANEJAMENTO_MULTIPLOS_INSTRUTORES.md)).

## Objetivo

Evoluir o MCP de assistente de planejamento de turmas para assistente de gestão operacional da unidade (SENAT), com consultas gerenciais somente leitura. A aprovação humana para operações que alteram o banco permanece exatamente como antes: o MCP não tem ferramenta de criação, aprovação, edição ou exclusão.

Exemplos de perguntas que as novas ferramentas respondem:

- Quais instrutores estão ociosos na próxima semana? → `consultar_ocupacao_semanal`
- Existem turmas sem instrutores escalados? → `listar_turmas` + `consultar_conflitos_cronograma`
- Qual instrutor possui a maior carga horária neste mês? → `consultar_carga_horaria_instrutor`
- Quais salas estarão livres no próximo sábado? → `consultar_disponibilidade_sala`
- Existem conflitos de horários na programação do próximo mês? → `consultar_conflitos_cronograma`
- Quais cursos conseguimos abrir em janeiro com os recursos disponíveis? → `consultar_disponibilidade_instrutor` + `consultar_disponibilidade_sala` + `consultar_indicadores_unidade`

## Ferramentas adicionadas (9)

Todas usam o escopo OAuth existente `planning:read`, anotações `readOnlyHint: true`, e executam em transação `repeatable read read only` sob RLS com a identidade do usuário (`store.read`). Não há migração nova, nem mudança no servidor de autorização, nem cadastro de clientes novo.

| Ferramenta | Entrada | Período | Fonte |
| --- | --- | --- | --- |
| `consultar_disponibilidade_instrutor` | `instrutorId`, `de?`, `ate?` | futuro, ≤ 180 dias, padrão 7 | RPC `consultar_planejamento_instrutor` + `computeInstructorTurns` |
| `consultar_agenda_instrutor` | `instrutorId`, `de?`, `ate?` | ≤ 180 dias, passado ≤ 366, padrão 7 | `aulas` (ID + legado por nome) + `events` + calendário |
| `listar_turmas` | `busca?`, `status?`, `cursoId?`, `instrutorId?`, `pagina?` | — | `turmas` + catálogo + agregado de aulas por turma |
| `consultar_disponibilidade_sala` | `sala?`, `de?`, `ate?`, `janelas?` | ≤ 180 dias, passado ≤ 366, padrão 7 | sem sala: lista de salas; com sala: ocupações + livres |
| `consultar_ferias_instrutores` | `instrutorId?`, `de?`, `ate?` | ≤ 366 dias, padrão 30 | `events` tipo `ferias`, dias consecutivos agrupados |
| `consultar_carga_horaria_instrutor` | `instrutorId?`, `de?`, `ate?` | ≤ 366 dias, padrão mês corrente | `aulas` não canceladas, minutos + horas-aula |
| `consultar_conflitos_cronograma` | `de?`, `ate?`, `instrutorId?`, `sala?` | ≤ 92 dias, passado ≤ 366, padrão 30 | 6 tipos de conflito (abaixo) |
| `consultar_ocupacao_semanal` | `de?`, `ate?`, `instrutorId?` | futuro, ≤ 92 dias, padrão 28 | rotina cadastrada + `computeInstructorTurns`, semanas seg–dom |
| `consultar_indicadores_unidade` | `de?`, `ate?` | ≤ 366 dias, padrão mês corrente | agregados de aulas, turmas, instrutores, rankings, calendário |

`consultar_habilitacoes_instrutor` foi **adiada** por decisão do Rodrigo: não existe cadastro permanente de competências no banco. As instruções do servidor proíbem deduzir habilitações; a relação de permitidos por disciplina continua explícita em cada proposta. Um cadastro formal (tabela + RLS + tela) é evolução separada.

## Semântica e limites

- **Datas** sempre `AAAA-MM-DD`, validadas; padrões calculados no fuso `America/Sao_Paulo`. Períodos inválidos, amplos demais ou no passado quando não permitido retornam erro 400 com mensagem orientativa.
- **Carga horária**: `minutos` é o relógio (fim − início); `horasAula` usa `carga_horaria_materia` quando presente e, na ausência, minutos ÷ hora-aula do curso (`catalogo_cursos.tipo_hora_min`, ou `cursos.minutos_por_hora` legado, ou 60). Aulas canceladas não contam. Aulas legadas sem `instrutor_id` são atribuídas por nome exato (trim/case), como nas RPCs existentes; sem correspondência, aparecem como “Sem instrutor vinculado”.
- **Conflitos** (6 tipos): `instrutor_sobreposto` (aula×aula e aula×evento), `sala_sobreposta` (aula×aula e aula×evento), `aula_em_ferias`, `feriado_bloqueio`, `sem_instrutor`, `turma_sem_instrutor` (turma ativa sem instrutor de referência com aulas no período). Cada conflito traz `aulaIds` para conferência.
- **Ocupação semanal**: semanas de segunda a domingo, recortadas no período. A capacidade vem da rotina cadastrada (`instrutor_rotinas`); feriados, bloqueios e férias de dia inteiro **descontam** da capacidade (não contam como trabalho). Sem rotina cadastrada, `capacidadeMinutos` e `ocupacaoPercentual` são `null` — os minutos de aulas ainda são informados. Somente futuro: para carga realizada no passado, usar `consultar_carga_horaria_instrutor`.
- **Sala** é texto livre (não há tabela de salas). A lista de salas conhecidas une `aulas.sala`, `events.room` e `turmas.sala_padrao`, normalizadas por trim/case. Os intervalos livres só são calculados quando o cliente informa `janelas` semanais; feriados/bloqueios bloqueiam o dia.
- **Caps e truncamento**: agenda/sala/férias 2000 linhas, carga 200 instrutores, conflitos 500, ocupação 100 instrutores, turmas 25 por página. Respostas truncadas sinalizam `truncado: true` (ou `proximaPagina`); nenhuma resposta esconde o excesso silenciosamente.
- **Isolamento**: toda consulta filtra por `tenant_id` do ator sob RLS; dados de outra unidade não aparecem (verificado no teste de integração com turma inserida em tenant distinto).

## Arquivos

- `utils/managementReports.ts`: helpers puros (períodos, mês, semanas, férias consecutivas, intervalos livres, arredondamento, ocupação).
- `server/planning/management.ts`: `ManagementService` com os 9 métodos e schemas Zod estritos.
- `server/planning/mcp.ts`: registro das 9 ferramentas + instruções atualizadas.
- `utils/instructorPlanning.ts`: `subtract` exportado (reuso no cálculo de sala livre; comportamento interno inalterado).
- `server/planning/service.ts`: `windowSchema` exportado (reuso na entrada de janelas da sala).
- `scripts/test_management_queries.mjs`: testes unitários dos helpers (`npm run test:management`, também incluído em `test:planning`).
- `scripts/test_planning_integration.mjs`: seção de gestão com seed próprio (2 instrutores, rotina, 2 turmas, 9 aulas incluindo legada e sem instrutor, reunião, férias de 3 dias, feriado) e asserções via MCP oficial + RLS.
- `scripts/test_course_planning.sql`: fixture ganhou `cursos.minutos_por_hora` (espelha a migration 003 de produção; aditivo, sem efeito nas regressões existentes).

## Verificações executadas localmente em 03/12/2026

- `node scripts/test_management_queries.mjs`: aprovado.
- `node scripts/test_planning_integration.mjs`: aprovado — 14 ferramentas no `tools/list`, todas as 9 de gestão com `readOnlyHint`, escopo `planning:read` suficiente para gestão e insuficiente para propor, viewer consulta, isolamento entre unidades, limites de período rejeitados, conflitos dos 6 tipos detectados, carga legada atribuída por nome, férias agrupadas, sala livre com feriado bloqueado, ocupação com capacidade nula sem rotina. Banco descartável local; Auth simulado; nenhum acesso à produção.
- `npm run test:planning`: aprovado (multi-instrutor, curso, serviço, disponibilidade, gestão).
- `npm run test:alfred`: 6/6 aprovado.
- `node node_modules/typescript/bin/tsc --noEmit`: aprovado.
- `npm run build`: aprovado; permanecem os avisos pré-existentes de chunk e imports mistos. O módulo novo é server-side e não entra no bundle do navegador.

## Publicação

Publicado em 03/12/2026 com o “sim” escrito do Rodrigo em resposta à pergunta do passo 2 do `DEPLOY_SAFETY_PROTOCOL.md`:

- Commit `2d8c8d6` enviado por fast-forward a `origin/main` (base `89533b1`, ponto de retorno).
- Push pela conta `rodrigotadei104-cyber` via `gh auth switch` (o helper de credencial é o gh; a conta ativa padrão não tem escrita neste repositório), restaurando a conta original em seguida.
- Deploy de produção `dpl_AEGa9Erzch839r9qLkvciMrc5DSM` confirmado READY para o commit publicado.
- Checks vivos somente leitura em `https://eduplanner-alpha.vercel.app` (4/4): discovery OAuth 200 com PKCE S256, resource metadata 200, MCP sem token 401 com challenge correto, cliente OAuth desconhecido 400 `invalid_client`. Nenhuma turma de teste criada; nenhum dado alterado.
- Sem migração nem variável nova; reversão = reverter o deploy, sem impacto em dados.

## Pendências após a publicação

1. Teste autenticado nos clientes reais (ChatGPT Plus e Claude) com as 14 ferramentas, incluindo negação/revogação de acesso.
2. Validação das consultas de gestão com dados reais autorizados da unidade, sem criar turmas de teste em produção.
3. `consultar_habilitacoes_instrutor` segue adiada; cadastro formal de competências é evolução separada.
