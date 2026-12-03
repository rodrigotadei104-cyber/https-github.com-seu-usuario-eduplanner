-- Additive preparation. Do not apply remotely without the release protocol.
-- The MCP connection uses opaque tokens, never the user's Supabase session token.
do $$ begin
 if exists(select 1 from pg_roles where rolname='eduplanner_planning_login') then
  raise exception 'A identidade de planejamento já existe. Confira sua origem antes de instalar.';
 end if;
 create role eduplanner_planning_login login noinherit nosuperuser nocreatedb nocreaterole nobypassrls;
end $$;
grant authenticated to eduplanner_planning_login;
create schema eduplanner_planning_private;
revoke all on schema eduplanner_planning_private from public,anon,authenticated;
grant usage on schema eduplanner_planning_private to eduplanner_planning_login;

create table eduplanner_planning_private.clients(
 id text primary key, name text not null, secret_hash text,
 redirect_uris jsonb not null check(jsonb_typeof(redirect_uris)='array'), active boolean not null default true
);
create table eduplanner_planning_private.authorizations(
 id uuid primary key, client_id text not null references eduplanner_planning_private.clients(id),
 redirect_uri text not null, state text not null, challenge text not null, scopes text[] not null,
 resource text not null, expires_at timestamptz not null,
 code_hash text unique, actor_id uuid references public.users(id) on delete cascade, tenant_id uuid, used_at timestamptz
);
create table eduplanner_planning_private.grants(
 id uuid primary key, actor_id uuid not null references public.users(id) on delete cascade, tenant_id uuid not null,
 client_id text not null references eduplanner_planning_private.clients(id), resource text not null,
 scopes text[] not null, revoked_at timestamptz, created_at timestamptz not null default now()
);
create table eduplanner_planning_private.tokens(
 hash text primary key, grant_id uuid not null references eduplanner_planning_private.grants(id) on delete cascade,
 kind text not null check(kind in ('access','refresh')), expires_at timestamptz not null, used_at timestamptz
);
alter table eduplanner_planning_private.authorizations add column grant_id uuid references eduplanner_planning_private.grants(id);
create table eduplanner_planning_private.proposals(
 id uuid primary key, actor_id uuid not null references public.users(id) on delete cascade,
 tenant_id uuid not null, request jsonb not null, snapshot jsonb, presentation jsonb not null, version text not null,
 expires_at timestamptz not null, created_at timestamptz not null default now(), applied_at timestamptz,
 result jsonb
);
create index planning_token_grant_idx on eduplanner_planning_private.tokens(grant_id);
create index planning_grant_actor_idx on eduplanner_planning_private.grants(actor_id);
create index planning_proposal_actor_idx on eduplanner_planning_private.proposals(actor_id,created_at);
do $$ declare t text; begin
 foreach t in array array['clients','authorizations','grants','tokens','proposals'] loop
  execute format('alter table eduplanner_planning_private.%I enable row level security',t);
  execute format('create policy backend_only on eduplanner_planning_private.%I to eduplanner_planning_login using (true) with check (true)',t);
  execute format('grant select,insert,update,delete on eduplanner_planning_private.%I to eduplanner_planning_login',t);
 end loop;
end $$;
-- No password or OAuth client credential is created by this migration.

create function public.conferir_cronograma_equipe(p_pedido jsonb,p_aplicar boolean default false,p_expected jsonb default null)
returns jsonb language plpgsql security invoker set search_path='' set lock_timeout='3s' as $$
declare
 u public.users%rowtype; c public.catalogo_cursos%rowtype; teacher public.instrutores%rowtype;
 existing public.turmas%rowtype; teacher_ids uuid[]; teacher_id uuid; main_teacher uuid;
 v_id uuid; v_numero text; v_sala text; v_inicio date; v_fim date; mph integer; n integer; changed integer;
 subjects jsonb; teachers jsonb:='[]'; routines jsonb:='{}'; planning jsonb; lessons jsonb; saved jsonb; snapshot jsonb;
 now_local timestamp := clock_timestamp() at time zone 'America/Sao_Paulo';
begin
 select * into u from public.users where id=auth.uid();
 if u.id is null or u.status::text<>'active' or u.role::text not in ('admin','editor','viewer')
 or (p_aplicar and u.role::text not in ('admin','editor')) then raise exception 'Sem permissão para este planejamento.'; end if;
 if jsonb_typeof(p_pedido) is distinct from 'object' or p_aplicar is null then raise exception 'Pedido inválido.'; end if;
 v_id:=(p_pedido->>'id')::uuid; v_numero:=btrim(p_pedido->>'numero'); v_sala:=btrim(p_pedido->>'sala');
 v_inicio:=(p_pedido->>'inicioBusca')::date; v_fim:=(p_pedido->>'fimBusca')::date;
 if v_id is null or nullif(v_numero,'') is null or length(v_numero)>80 or nullif(v_sala,'') is null or length(v_sala)>160 then raise exception 'Informe o número da turma e a sala.'; end if;
 if v_inicio is null or v_fim is null or v_inicio<now_local::date or v_fim<v_inicio or v_fim-v_inicio>179 then raise exception 'Consulte um período futuro de até 180 dias.'; end if;
 if jsonb_typeof(p_pedido->'instrutores') is distinct from 'array' or jsonb_array_length(p_pedido->'instrutores') not between 1 and 100
 or jsonb_typeof(p_pedido->'permitidos') is distinct from 'object' or jsonb_typeof(p_pedido->'referencias') is distinct from 'object'
 or jsonb_typeof(p_pedido->'aulas') is distinct from 'array' then raise exception 'Defina os instrutores, referências e permitidos por disciplina.'; end if;
 select array_agg(x::uuid order by x) into teacher_ids from jsonb_array_elements_text(p_pedido->'instrutores') x;
 if (select count(distinct x) from unnest(teacher_ids) x)<>cardinality(teacher_ids) or array_position(teacher_ids,null) is not null then raise exception 'Instrutores repetidos ou inválidos.'; end if;
 n:=jsonb_array_length(p_pedido->'aulas');
 if n not between 1 and 500 then raise exception 'A proposta deve conter de 1 a 500 aulas.'; end if;
 if exists(select 1 from jsonb_array_elements(p_pedido->'aulas') a where jsonb_typeof(a) is distinct from 'object'
 or coalesce(a->>'data','') !~ '^\d{4}-\d{2}-\d{2}$' or coalesce(a->>'inicio','') !~ '^([01]\d|2[0-3]):[0-5]\d$'
 or coalesce(a->>'fim','') !~ '^([01]\d|2[0-3]):[0-5]\d$' or nullif(a->>'disciplinaId','') is null or nullif(a->>'instrutorId','') is null) then raise exception 'Há aula com campos inválidos.'; end if;
 select jsonb_agg(jsonb_build_object('data',a.data,'inicio',a.inicio,'fim',a.fim,'disciplinaId',a."disciplinaId",'instrutorId',a."instrutorId")
 order by a.data,a.inicio,a.fim,a."disciplinaId",a."instrutorId") into lessons
 from jsonb_to_recordset(p_pedido->'aulas') a(data date,inicio time,fim time,"disciplinaId" uuid,"instrutorId" uuid);
 main_teacher:=(lessons->0->>'instrutorId')::uuid;
 if p_aplicar then
  lock table public.aulas,public.events,public.turmas in share row exclusive mode;
  lock table public.catalogo_cursos,public.disciplinas_curso,public.instrutor_rotinas,public.feriados,public.datas_bloqueadas in share mode;
  now_local:=clock_timestamp() at time zone 'America/Sao_Paulo';
  select * into existing from public.turmas where id=v_id and tenant_id=u.tenant_id;
  if existing.id is not null then
   select jsonb_agg(jsonb_build_object('data',a.data,'inicio',a.horario_inicio,'fim',a.horario_fim,'disciplinaId',a.disciplina_id,'instrutorId',a.instrutor_id)
   order by a.data,a.horario_inicio,a.horario_fim,a.disciplina_id,a.instrutor_id) into saved
   from public.aulas a where a.tenant_id=u.tenant_id and a.turma_id=v_id and a.sala=v_sala;
   if existing.numero_turma=v_numero and existing.curso_id=(p_pedido->>'curso')::uuid and existing.instrutor_id=main_teacher
   and existing.sala_padrao=v_sala and saved=lessons and (select count(*) from public.aulas a where a.tenant_id=u.tenant_id and a.turma_id=v_id)=n then
    return jsonb_build_object('applied',true,'turmaId',v_id,'count',n,'snapshot',p_expected);
   end if;
   raise exception 'Este pedido já foi registrado com outros dados.';
  end if;
 end if;
 select * into c from public.catalogo_cursos where id=(p_pedido->>'curso')::uuid and tenant_id=u.tenant_id and ativo is true;
 if c.id is null then raise exception 'Curso indisponível nesta unidade.'; end if;
 if coalesce(nullif(c.tipo_hora_min,''),'60') not in ('50','60') then raise exception 'Confira a duração da hora-aula.'; end if;
 mph:=coalesce(nullif(c.tipo_hora_min,''),'60')::integer;
 select jsonb_agg(to_jsonb(d) order by d.ordem nulls last,d.id) into subjects from public.disciplinas_curso d where d.curso_id=c.id and d.tenant_id=u.tenant_id;
 if subjects is null or c.carga_total_horas is null or c.carga_total_horas<=0 or exists(select 1 from public.disciplinas_curso d where d.curso_id=c.id and d.tenant_id=u.tenant_id
 and (d.carga_horas is null or d.carga_horas<=0 or abs(d.carga_horas*mph-round(d.carga_horas*mph))>.000001))
 or abs(coalesce((select sum(d.carga_horas) from public.disciplinas_curso d where d.curso_id=c.id and d.tenant_id=u.tenant_id),0)-c.carga_total_horas)>.000001 then raise exception 'Confira as cargas do catálogo.'; end if;
 if exists(select 1 from jsonb_object_keys(p_pedido->'permitidos') k where not exists(select 1 from public.disciplinas_curso d where d.id::text=k and d.curso_id=c.id and d.tenant_id=u.tenant_id)) then raise exception 'Há permissão de outra disciplina.'; end if;
 for teacher_id in select unnest(teacher_ids) loop
  select * into teacher from public.instrutores where id=teacher_id and tenant_id=u.tenant_id and active is not false;
  if teacher.id is null then raise exception 'Instrutor indisponível nesta unidade.'; end if;
  if not public.validar_rotina_instrutor(p_pedido->'referencias'->teacher_id::text->'janelas') then raise exception 'Referência de horários inválida.'; end if;
  planning:=public.consultar_planejamento_instrutor(teacher_id,v_inicio,v_fim);
  teachers:=teachers||jsonb_build_array(to_jsonb(teacher));
  routines:=jsonb_set(routines,array[teacher_id::text],planning->'routine',true);
  if exists(select 1 from jsonb_to_recordset(lessons) a(data date,inicio time,fim time,"instrutorId" uuid)
  where a."instrutorId"=teacher_id and not exists(select 1 from jsonb_array_elements(p_pedido->'referencias'->teacher_id::text->'janelas') w
   where (w->>'dia')::integer=extract(dow from a.data)::integer and (w->>'inicio')::time<=a.inicio and (w->>'fim')::time>=a.fim)) then raise exception 'Há aula fora da referência de horários.'; end if;
  if exists(select 1 from jsonb_to_recordset(lessons) a(data date,inicio time,fim time,"instrutorId" uuid) join jsonb_array_elements(planning->'eventos') e on (e->>'data')::date=a.data
  where a."instrutorId"=teacher_id and (e->>'protegido')::boolean is true and (e->>'inicio')::time<a.fim and (e->>'fim')::time>a.inicio) then raise exception 'Há aula em intervalo protegido.'; end if;
 end loop;
 if exists(select 1 from public.disciplinas_curso d where d.curso_id=c.id and d.tenant_id=u.tenant_id
 and (jsonb_typeof(p_pedido->'permitidos'->d.id::text) is distinct from 'array' or p_pedido->'permitidos'->d.id::text='[]')) then raise exception 'Defina os permitidos de todas as disciplinas.'; end if;
 if exists(select 1 from jsonb_each(p_pedido->'permitidos') p cross join lateral jsonb_array_elements_text(p.value) v where not v::uuid=any(teacher_ids))
 then raise exception 'Instrutor permitido não selecionado.'; end if;
 if exists(select 1 from jsonb_to_recordset(lessons) a(data date,inicio time,fim time,"disciplinaId" uuid,"instrutorId" uuid)
 where a.data<v_inicio or a.data>v_fim or a.inicio>=a.fim or a.data+a.inicio<=now_local
 or not a."instrutorId"=any(teacher_ids) or not (p_pedido->'permitidos'->a."disciplinaId"::text ? a."instrutorId"::text)
 or not exists(select 1 from public.disciplinas_curso d where d.id=a."disciplinaId" and d.curso_id=c.id and d.tenant_id=u.tenant_id)) then raise exception 'Há aula passada, fora da busca ou atribuição não permitida.'; end if;
 if exists(select 1 from public.disciplinas_curso d where d.curso_id=c.id and d.tenant_id=u.tenant_id and
 abs(coalesce((select sum(extract(epoch from(a.fim-a.inicio))/60) from jsonb_to_recordset(lessons) a(inicio time,fim time,"disciplinaId" uuid) where a."disciplinaId"=d.id),0)-d.carga_horas*mph)>.000001) then raise exception 'Carga distribuída incorreta por disciplina.'; end if;
 if exists(select 1 from jsonb_array_elements(lessons) with ordinality a(x,n) join jsonb_array_elements(lessons) with ordinality b(x,n)
 on a.n<b.n and a.x->>'data'=b.x->>'data' and (a.x->>'inicio')::time<(b.x->>'fim')::time and (a.x->>'fim')::time>(b.x->>'inicio')::time) then raise exception 'Há aulas sobrepostas da mesma turma.'; end if;
 if exists(with ranked as (select d.id,row_number() over(order by d.ordem nulls last,d.id) r from public.disciplinas_curso d where d.curso_id=c.id and d.tenant_id=u.tenant_id),
 seq as (select r.r,lag(r.r) over(order by a.data,a.inicio) previous from jsonb_to_recordset(lessons) a(data date,inicio time,"disciplinaId" uuid) join ranked r on r.id=a."disciplinaId") select 1 from seq where r<previous) then raise exception 'Sequência das disciplinas inválida.'; end if;
 if exists(select 1 from public.turmas t where t.tenant_id=u.tenant_id and lower(btrim(t.numero_turma))=lower(v_numero))
 or exists(select 1 from public.aulas a where a.tenant_id=u.tenant_id and lower(btrim(a.numero_turma))=lower(v_numero)) then raise exception 'Número de turma já existe.'; end if;
 snapshot:=jsonb_build_object('curso',to_jsonb(c),'disciplinas',subjects,'instrutores',teachers,'rotinas',routines,
 'numero',v_numero,'sala',v_sala,'aulas',lessons,'inicioBusca',v_inicio,'fimBusca',v_fim,'permitidos',p_pedido->'permitidos','referencias',p_pedido->'referencias');
 if p_aplicar and (p_expected is null or snapshot is distinct from p_expected) then raise exception 'Os dados mudaram. Gere e aprove uma nova proposta.'; end if;
 if exists(select 1 from jsonb_to_recordset(lessons) a(data date,inicio time,fim time,"instrutorId" uuid)
 join public.instrutores i on i.id=a."instrutorId" and i.tenant_id=u.tenant_id
 join public.aulas b on b.tenant_id=u.tenant_id and b.data=a.data where b.status::text is distinct from 'cancelada'
 and (b.instrutor_id=i.id or (b.instrutor_id is null and lower(btrim(b.nome_instrutor))=lower(btrim(i.nome))) or lower(btrim(b.sala))=lower(v_sala))
 and (b.horario_inicio is null or b.horario_fim is null or b.horario_fim<=b.horario_inicio or (b.horario_inicio<a.fim and b.horario_fim>a.inicio))) then raise exception 'Há conflito de instrutor ou sala com outra aula.'; end if;
 if exists(select 1 from jsonb_to_recordset(lessons) a(data date,inicio time,fim time,"instrutorId" uuid) join public.events e on e.tenant_id=u.tenant_id and e.date=a.data
 where e.status is distinct from 'cancelado' and (e.instructor_id=a."instrutorId" or lower(btrim(e.room))=lower(v_sala))
 and ((e.instructor_id=a."instrutorId" and e.type='ferias') or e.start_time is null or e.end_time is null or e.end_time<=e.start_time or(e.start_time<a.fim and e.end_time>a.inicio))) then raise exception 'Há evento ou férias no horário.'; end if;
 if exists(select 1 from jsonb_to_recordset(lessons) a(data date) join public.feriados f on f.tenant_id=u.tenant_id and f.data=a.data where f.ativo is true)
 or exists(select 1 from jsonb_to_recordset(lessons) a(data date) join public.datas_bloqueadas b on b.tenant_id=u.tenant_id and b.data=a.data where b.ativo is true) then raise exception 'Há feriado ou bloqueio nas datas.'; end if;
 if not p_aplicar then return jsonb_build_object('applied',false,'turmaId',null,'count',n,'snapshot',snapshot); end if;
 insert into public.turmas(id,tenant_id,numero_turma,curso_id,instrutor_id,sala_padrao,data_inicio,dias_semana_selecionados,horarios_do_dia,status)
 values(v_id,u.tenant_id,v_numero,c.id,main_teacher,v_sala,(lessons->0->>'data')::date,array[]::integer[],'[]','planejada');
 insert into public.aulas(id,tenant_id,turma_id,disciplina_id,instrutor_id,numero_turma,sala,data,horario_inicio,horario_fim,status,auto_gerada,carga_horaria_materia,nome_curso,nome_materia,nome_instrutor)
 select gen_random_uuid(),u.tenant_id,v_id,a."disciplinaId",a."instrutorId",v_numero,v_sala,a.data,a.inicio,a.fim,'agendada',true,
 round(extract(epoch from(a.fim-a.inicio))/60/mph,6),c.nome_curso,d.nome_disciplina,i.nome
 from jsonb_to_recordset(lessons) a(data date,inicio time,fim time,"disciplinaId" uuid,"instrutorId" uuid)
 join public.disciplinas_curso d on d.id=a."disciplinaId" and d.tenant_id=u.tenant_id and d.curso_id=c.id
 join public.instrutores i on i.id=a."instrutorId" and i.tenant_id=u.tenant_id;
 get diagnostics changed=row_count;
 if changed<>n then raise exception 'Criação incompleta; operação revertida.'; end if;
 insert into public.audit_logs(tenant_id,user_id,user_email,user_role,action,entity,entity_id,details,result)
 values(u.tenant_id,u.id,u.email,u.role::text,'CREATE','turma',v_id,jsonb_build_object('type','COURSE_SCHEDULE_CREATE','source','MULTI_INSTRUCTOR_PROPOSAL','count',n,'proposal',snapshot),'success');
 return jsonb_build_object('applied',true,'turmaId',v_id,'count',changed,'snapshot',snapshot);
end $$;
revoke all on function public.conferir_cronograma_equipe(jsonb,boolean,jsonb) from public,anon;
grant execute on function public.conferir_cronograma_equipe(jsonb,boolean,jsonb) to authenticated;
