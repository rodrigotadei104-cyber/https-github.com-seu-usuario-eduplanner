-- Loaded only by the existing disposable PostgreSQL test transaction.
\ir ../supabase/migrations/20261203044144_planejamento_equipe_propostas.sql
create function pg_temp.team_request() returns jsonb language sql as $$
 select jsonb_build_object('id','84000000-0000-0000-0000-000000000001','curso','80000000-0000-0000-0000-000000000001',
 'instrutores',jsonb_build_array('20000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000002'),
 'permitidos',jsonb_build_object('81000000-0000-0000-0000-000000000001',jsonb_build_array('20000000-0000-0000-0000-000000000001'),
 '81000000-0000-0000-0000-000000000002',jsonb_build_array('20000000-0000-0000-0000-000000000002')),
 'referencias',jsonb_build_object('20000000-0000-0000-0000-000000000001',jsonb_build_object('janelas',jsonb_build_array(jsonb_build_object('dia',extract(dow from(current_date+80))::int,'inicio','08:00','fim','12:00'))),
 '20000000-0000-0000-0000-000000000002',jsonb_build_object('janelas',jsonb_build_array(jsonb_build_object('dia',extract(dow from(current_date+80))::int,'inicio','08:00','fim','12:00')))),
 'numero','EQUIPE','sala','Sala Equipe','inicioBusca',current_date+80,'fimBusca',current_date+80,
 'aulas',jsonb_build_array(jsonb_build_object('data',current_date+80,'inicio','08:00','fim','09:40','disciplinaId','81000000-0000-0000-0000-000000000001','instrutorId','20000000-0000-0000-0000-000000000001'),
 jsonb_build_object('data',current_date+80,'inicio','09:40','fim','11:20','disciplinaId','81000000-0000-0000-0000-000000000002','instrutorId','20000000-0000-0000-0000-000000000002')))
$$;
grant execute on function pg_temp.team_request() to authenticated;
set role authenticated;
select set_config('test.user_id','00000000-0000-0000-0000-000000000001',false);
do $$ declare req jsonb:=pg_temp.team_request(); p jsonb; r jsonb;
begin
 p:=public.conferir_cronograma_equipe(req,false);
 perform pg_temp.assert_ok((p->>'applied')::boolean=false and not exists(select 1 from public.turmas where numero_turma='EQUIPE'),'prévia da equipe sem turma');
 perform pg_temp.expect_failure(format('select public.conferir_cronograma_equipe(%L,false)',jsonb_set(req,'{permitidos,81000000-0000-0000-0000-000000000002}','[]')),'permitidos');
 perform pg_temp.expect_failure(format('select public.conferir_cronograma_equipe(%L,false)',jsonb_set(req,'{aulas,1,instrutorId}','"20000000-0000-0000-0000-000000000001"')),'não permitida');
 perform pg_temp.expect_failure(format('select public.conferir_cronograma_equipe(%L,false)',jsonb_set(req,'{aulas,1,inicio}','"09:30"')),'Carga distribuída');
 perform pg_temp.expect_failure(format('select public.conferir_cronograma_equipe(%L,true,%L)',req,'{}'::jsonb),'mudaram');
 insert into public.events values(gen_random_uuid(),'10000000-0000-0000-0000-000000000001','20000000-0000-0000-0000-000000000002',null,'Novo compromisso',current_date+80,'10:00','11:00','outro','agendado');
 perform pg_temp.expect_failure(format('select public.conferir_cronograma_equipe(%L,true,%L)',req,p->'snapshot'),'evento');
 perform pg_temp.assert_ok(not exists(select 1 from public.turmas where numero_turma='EQUIPE'),'conflito na segunda pessoa não deixa turma parcial');
 delete from public.events where name='Novo compromisso';
 r:=public.conferir_cronograma_equipe(req,true,p->'snapshot');
 perform pg_temp.assert_ok((r->>'applied')::boolean and (select count(distinct instrutor_id)=2 and sum(carga_horaria_materia)=4 from public.aulas where turma_id=(req->>'id')::uuid),'carga total preservada com dois instrutores');
 r:=public.conferir_cronograma_equipe(req,true,p->'snapshot');
 perform pg_temp.assert_ok((select count(*)=2 from public.aulas where turma_id=(req->>'id')::uuid),'repetição de equipe não duplica');
end $$;
select set_config('test.user_id','00000000-0000-0000-0000-000000000002',false);
select pg_temp.expect_failure('select public.conferir_cronograma_equipe(pg_temp.team_request(),true,''{}'')','Sem permissão');
reset role;
select pg_temp.assert_ok(not has_function_privilege('anon','public.conferir_cronograma_equipe(jsonb,boolean,jsonb)','EXECUTE'),'anon não grava equipe');
select pg_temp.assert_ok(not has_schema_privilege('authenticated','eduplanner_planning_private','USAGE'),'sessão comum não lê tokens e propostas privadas');
\echo 'OK: equipe, permitidos por disciplina, RLS, evento após prévia e idempotência.'
