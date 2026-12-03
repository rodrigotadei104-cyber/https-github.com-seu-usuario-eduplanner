// The client cannot choose a tenant. RLS enforces the very same tenant independently.
// Parameters are bound by the PostgreSQL driver; this query is also exercised in local tests.
export const alfredTenant = 'a0000000-0000-0000-0000-000000000001';
export const readAvailability = `
with params as (
  select $1::uuid tenant, lower(btrim($2::text)) pessoa, $3::date de, $4::date ate, lower(btrim($5::text)) sala
), options as (
  select i.id, i.nome, lower(btrim(i.nome))=p.pessoa exact
  from public.instrutores i cross join params p
  where i.tenant_id=p.tenant and i.active is not false
    and strpos(lower(btrim(i.nome)),p.pessoa)>0
  order by exact desc, i.id limit 2
), candidates as (
  select * from options where exact or not exists (select from options where exact)
), i as (
  select * from candidates where (select count(*) from candidates)=1
), date_keys as (
  select dt::date data, extract(dow from dt)::integer dow
  from params p cross join lateral generate_series(p.de::timestamp,p.ate::timestamp,'1 day'::interval) dt
), room_ok as (
  select p.sala is null
     or exists(select from public.aulas a where a.tenant_id=p.tenant and lower(btrim(a.sala))=p.sala)
     or exists(select from public.events e where e.tenant_id=p.tenant and lower(btrim(e.room))=p.sala) ok from params p
), classes as (
  select a.data, a.horario_inicio inicio,a.horario_fim fim,false integral,
    case when a.instrutor_id=i.id or (a.instrutor_id is null and lower(btrim(a.nome_instrutor))=lower(btrim(i.nome)))
    then 'aula' else 'sala' end tipo
  from public.aulas a join params p on a.tenant_id=p.tenant cross join i
  where a.data between p.de and p.ate and a.status::text is distinct from 'cancelada'
    and (a.instrutor_id=i.id or (a.instrutor_id is null and lower(btrim(a.nome_instrutor))=lower(btrim(i.nome)))
    or (p.sala is not null and lower(btrim(a.sala))=p.sala))
), ev as (
  select e.date data,e.start_time inicio,e.end_time fim,
    coalesce(e.instructor_id=i.id and e.type='ferias',false) integral,
    case when e.instructor_id=i.id and e.type='ferias' then 'ferias'
         when e.instructor_id=i.id then 'evento' else 'sala' end tipo
  from public.events e join params p on e.tenant_id=p.tenant cross join i
  where e.date between p.de and p.ate and e.status::text is distinct from 'cancelado'
    and (e.instructor_id=i.id or (p.sala is not null and lower(btrim(e.room))=p.sala))
), pauses as (
  select d.data,(w->>'inicio')::time inicio,(w->>'fim')::time fim,false integral,'pausa' tipo
  from public.instrutor_rotinas r join params p on r.tenant_id=p.tenant join i on r.instrutor_id=i.id
  cross join lateral jsonb_array_elements(r.pausas) w join date_keys d on d.dow=(w->>'dia')::int
  union all
  select d.data,g.inicio::time,g.fim::time,false,'pausa'
  from public.instrutor_rotinas r join params p on r.tenant_id=p.tenant join i on r.instrutor_id=i.id
  cross join lateral (
    select (w->>'dia')::int dow,w->>'fim' inicio,
       lead(w->>'inicio') over (partition by w->>'dia' order by w->>'inicio') fim
    from jsonb_array_elements(r.janelas) w
  ) g join date_keys d on d.dow=g.dow where g.inicio<g.fim
), blocks as (
  select f.data,null::time inicio,null::time fim,true integral,'feriado' tipo
  from public.feriados f join params p on f.tenant_id=p.tenant
  where f.ativo is true and f.data between p.de and p.ate
  union all
  select b.data,null::time,null::time,true,'bloqueio'
  from public.datas_bloqueadas b join params p on b.tenant_id=p.tenant
  where b.ativo is true and b.data between p.de and p.ate
), busy as (
  select * from classes union all select * from ev union all select * from pauses union all select * from blocks
)
select case when not exists(select from candidates) then 'not_found'
            when not exists(select from i) then 'ambiguous'
            when not (select ok from room_ok) then 'unknown_room'
            else 'ok' end kind,
       (select nome from i) instrutor,
       coalesce((select jsonb_agg(jsonb_build_object('data',data::text,'inicio',inicio::text,'fim',fim::text,
              'integral',integral,'tipo',tipo) order by data,inicio,fim,tipo) from busy),'[]'::jsonb) rows
`;

export function queryArgs(input){return [alfredTenant,input.instrutor,input.inicio,input.fim,input.sala];}
