-- Prepare only after an approved preflight. Not an automatic migration.
-- Provision a separate LOGIN, with only this role, out of band; never commit its password.
-- Grants below are limited to fields used by the integration. No write grants.
begin;
set local lock_timeout='3s';
create role eduplanner_alfred_read nologin nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
-- Production exposed two exact routine signatures via PUBLIC. Preserve previously
-- available access for existing application/custom roles, but not for Alfred's role.
-- Do not broaden the remediation to other routines; the invariant below blocks them.
do $$
declare sig text; oid_routine oid; consumer text; existing_consumers text[];
begin
  foreach sig in array array[
    'public.get_current_tenant_id()',
    'public.import_update_course_transaction(uuid,uuid,jsonb,jsonb,jsonb,uuid)'
  ] loop
    oid_routine := to_regprocedure(sig);
    if oid_routine is null then continue; end if;
    if not exists (
      select 1 from pg_proc p cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) acl
      where p.oid=oid_routine and acl.grantee=0 and acl.privilege_type='EXECUTE'
    ) then continue; end if;
    select coalesce(array_agg(r.rolname::text),array[]::text[]) into existing_consumers
      from pg_roles r
      where r.rolname not in ('eduplanner_alfred_read','eduplanner_alfred_login')
        and (r.rolname in ('anon','authenticated','service_role') or r.rolname !~ '^pg_')
        and has_function_privilege(r.oid,oid_routine,'EXECUTE');
    execute format('revoke execute on function %s from public',oid_routine::regprocedure);
    foreach consumer in array existing_consumers loop
      if not has_function_privilege(consumer,oid_routine,'EXECUTE') then
        execute format('grant execute on function %s to %I',oid_routine::regprocedure,consumer);
      end if;
    end loop;
  end loop;
end $$;
grant usage on schema public to eduplanner_alfred_read;
grant select (id, tenant_id, nome, active) on public.instrutores to eduplanner_alfred_read;
grant select (tenant_id, data, instrutor_id, nome_instrutor, horario_inicio, horario_fim, sala, status) on public.aulas to eduplanner_alfred_read;
grant select (tenant_id, date, instructor_id, start_time, end_time, room, status, type) on public.events to eduplanner_alfred_read;
grant select (tenant_id, instrutor_id, janelas, pausas) on public.instrutor_rotinas to eduplanner_alfred_read;
grant select (tenant_id, data, ativo) on public.feriados, public.datas_bloqueadas to eduplanner_alfred_read;

-- A restrictive policy is intentional: even a pre-existing permissive policy cannot widen the tenant.
do $$
declare rel text;
begin
  foreach rel in array array['instrutores','aulas','events','instrutor_rotinas','feriados','datas_bloqueadas']
  loop
    if not exists (select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
      where n.nspname='public' and c.relname=rel and c.relrowsecurity)
    then raise exception 'RLS deve estar ativa em %', rel; end if;
    execute format('create policy alfred_select on public.%I as permissive for select to eduplanner_alfred_read using (true)',rel);
    execute format('create policy alfred_tenant on public.%I as restrictive for select to eduplanner_alfred_read using (tenant_id = %L::uuid)',
      rel,'a0000000-0000-0000-0000-000000000001');
  end loop;
end $$;

-- Block rollout if PUBLIC or a pre-existing privilege gives this identity access beyond the grant.
do $$
declare role_name constant text := 'eduplanner_alfred_read'; rel record;
begin
  for rel in select c.oid,c.relname,c.relkind from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind in ('r','p','v','m','f','S')
  loop
    if rel.relkind = 'S' then
      if has_sequence_privilege(role_name,rel.oid,'USAGE,SELECT,UPDATE') then
        raise exception 'Grant herdado em sequência public.%',rel.relname;
      end if;
      continue;
    end if;
    if has_table_privilege(role_name,rel.oid,'INSERT, UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES')
       or has_any_column_privilege(role_name,rel.oid,'INSERT, UPDATE, REFERENCES')
       or has_table_privilege(role_name,rel.oid,'SELECT')
       or (rel.relname not in ('instrutores','aulas','events','instrutor_rotinas','feriados','datas_bloqueadas')
           and has_any_column_privilege(role_name,rel.oid,'SELECT')) then
      raise exception 'Grant herdado não permitido em public.%',rel.relname;
    end if;
  end loop;
  if exists (
    select 1 from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public' and c.relkind in ('r','p','v','m','f')
      and a.attnum>0 and not a.attisdropped and has_column_privilege(role_name,c.oid,a.attnum,'SELECT')
      and not case c.relname
        when 'instrutores' then a.attname in ('id','tenant_id','nome','active')
        when 'aulas' then a.attname in ('tenant_id','data','instrutor_id','nome_instrutor','horario_inicio','horario_fim','sala','status')
        when 'events' then a.attname in ('tenant_id','date','instructor_id','start_time','end_time','room','status','type')
        when 'instrutor_rotinas' then a.attname in ('tenant_id','instrutor_id','janelas','pausas')
        when 'feriados' then a.attname in ('tenant_id','data','ativo')
        when 'datas_bloqueadas' then a.attname in ('tenant_id','data','ativo')
        else false end
  ) then raise exception 'Grant PUBLIC permite ler uma coluna fora do escopo'; end if;
  if has_schema_privilege(role_name,'public','CREATE') then raise exception 'Grant PUBLIC permite criar no schema public'; end if;
  if exists (select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
             where n.nspname='public' and (p.provolatile='v' or p.prosecdef)
             and has_function_privilege(role_name,p.oid,'EXECUTE')) then
     raise exception 'A credencial herdaria EXECUTE em rotina pública privilegiada ou VOLATILE; revisar grants antes de criar.';
  end if;
end $$;
commit;
