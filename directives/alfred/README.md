# Consulta de disponibilidade de Araraquara para o Alfred

**Estado:** habilitada em produção (check vivo sem token em 03/12/2026 respondeu 401 = credenciais configuradas). Melhorias de desempenho aplicadas localmente em 03/12/2026, pendentes de publicação. Base original: `02ab894114000f2cdcf228ec1777b458a06d242f`. Os testes continuam locais e os dados são fictícios.

## Contrato

`GET /api/alfred-disponibilidade?instrutor=Diniz&inicio=2027-01-01&fim=2027-01-31&diaSemana=6`

- Autorização: cabeçalho `Authorization: Bearer <segredo>`; nunca na URL. A busca aceita trecho de nome, dando prioridade ao nome exato. Se ambígua, pede o nome completo e não lista outras pessoas.
- `diaSemana` é opcional (0=domingo, 6=sábado), assim como `sala`. Uma sala deve corresponder a um nome já registrado em aulas ou eventos; uma sala sem histórico exige conferência manual. Aceita até 31 dias e recusa datas passadas.
- A resposta contém somente a classificação dos turnos 08h–12h e 13h–17h, no fuso de São Paulo, e os tipos de conflito: aula, evento, férias, sala, feriado, bloqueio ou pausa.
- `sem_conflito` não significa que existe jornada confirmada, reserva, sala reconhecida fora do EduPlanner ou disponibilidade pessoal confirmada. Uma falha de banco devolve 503, nunca disponibilidade presumida.

## Isolamento

A consulta reaproveita as regras da agenda aplicáveis à leitura, inclusive compromissos antigos por nome, férias integrais, pausas e intervalos entre turnos. Ela não chama a função de gravação nem usa a conta administrativa ou uma chave `service_role`. Usa uma conexão PostgreSQL dedicada, TLS com verificação do certificado, identidade verificada no início da transação, prazo de consulta e transação somente leitura. A credencial tem acesso só às colunas selecionadas e políticas RLS restritivas à unidade; o cliente não pode informar outro tenant. Sem URL ou token provisionados, a rota responde 503.

Referências: [funções Node na Vercel](https://vercel.com/docs/functions/runtimes/node-js), [papéis no Supabase](https://supabase.com/docs/guides/database/postgres/roles), [conexão PostgreSQL no Supabase](https://supabase.com/docs/guides/database/connecting-to-postgres).

## Pré-ativação (não executada)

1. Confirmar produção, domínio, commit, UUID da unidade, colunas e políticas reais. Validar o SQL primeiro em ambiente isolado que replique schemas, grants e RLS; não assumir que o esquema de fixtures corresponde ao esquema de produção. A correção troca a concessão PUBLIC nas assinaturas exatas das duas funções verificadas por concessões equivalentes às roles existentes que podiam chamá-las. Em produção, revisar os papéis preservados antes de aplicar. O script ainda aborta diante de qualquer outra permissão herdada incompatível.
2. Em ambiente isolado, usar login dedicado `eduplanner_alfred_login`, membro apenas de `eduplanner_alfred_read`, sem grants próprios, sem propriedade de objetos, sem acesso administrativo. Aplicar somente após aprovação separada; a rotina de provisionamento/palavra-passe não faz parte do patch. Auditar schemas acessíveis ao login, grants e roles herdados, ausência de acesso a funções de escrita, leitura de dados de outra unidade, compatibilidade TLS e relatório de segurança.
3. Configurar `ALFRED_EDUPLANNER_DB_URL` para esse login e `ALFRED_EDUPLANNER_TOKEN` (64 caracteres hexadecimais aleatórios) como segredos no escopo do servidor, sem prefixo `VITE_`. Guardar no meio seguro indicado para o cliente do Alfred, não no chat, na URL ou no repositório. Não reusar credenciais de operador. Habilitar e testar a chamada autenticada do cliente antes de anunciar acesso estável.
4. Só ao publicar: seguir `DEPLOY_SAFETY_PROTOCOL.md`; verificar remoto/e-mail/branch e esperar o “Sim” explícito para push e CI/CD. Depois comparar consultas autorizadas de dias ocupados e livres com o Mapa de Instrutores. Para desativar imediatamente, retirar a credencial do cliente, revogar o login e retirar a configuração do servidor conforme o procedimento operacional aprovado. Sem cadeia de deploy e segredo ativo, a consulta não funciona em produção. Para reverter o ajuste de ACL, prefira desativar/remover primeiro a identidade de Alfred; não volte a conceder EXECUTE a PUBLIC com essa identidade ativa.

## Validação local

`npm ci`, `npm run test:alfred`, `npm run build`. Os testes usam PostgreSQL descartável via PGlite e HTTP local, com dados fictícios; não existem credenciais do EduPlanner nos testes ou no patch. Também verificar o endpoint no ambiente de testes da Vercel antes de ativar.

## Desempenho (medido em produção em 03/12/2026, consultas somente leitura)

Custo por request antes da melhoria: check de identidade/isolamento ~78 ms (varredura de `pg_proc` + `has_function_privilege` a cada chamada); planejamento da consulta de disponibilidade ~25 ms (`prepare: false` replaneja o CTE a cada chamada); execução ~28 ms (2.691 aulas e 302 eventos na unidade; o seq scan de `events` custa 0,1 ms — índice novo desnecessário nesse volume). Vercel `iad1` e banco `us-east-1`: mesma região, RTT ~1–5 ms.

Mudanças (somente código, sem migração nem configuração nova):

1. `identityGuard` com TTL de 60 s por conexão: revalida a identidade em conexão nova e ao vencer o prazo; falha de identidade nunca entra no cache. Trade-off assumido: deriva de privilégios é detectada em ≤ 60 s em vez de imediatamente; o statement de disponibilidade continua sendo um SELECT read-only fixo, então deriva não o transforma em escrita.
2. `prepare` adaptativo: `true` fora da porta 6543 (pooler transacional não sustenta prepared statements); amortiza o planejamento da consulta entre requests.
3. Pool: `idle_timeout` 60 s e `max: 2` (antes 10 s / 1), mesmo papel de menor privilégio e transação somente leitura; `statement_timeout` de 4 s mantido.
4. Sem cache de resposta (fail-closed preservado) e sem índices novos (desnecessários no volume atual).

Efeito esperado: ~130 ms → ~30 ms de banco por request quente. Validação: `npm run test:alfred` 7/7 (inclui teste do guard: cache por TTL, revalidação após o prazo e falha nunca cacheada), `node --check` da rota, `tsc --noEmit` e `npm run build`.
