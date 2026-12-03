import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { PGlite } from '@electric-sql/pglite';
import { availabilityHandler, identityGuard, alfredAccount } from '../server/alfred-availability.mjs';
import { alfredTenant, queryArgs, readAvailability } from '../server/alfred-agenda-query.mjs';
import unconfiguredRoute from '../api/alfred-disponibilidade.js';

const token = 'ab'.repeat(32);
const fixed=()=>new Date('2026-12-03T13:00:00.000Z');
const otherTenant = 'b0000000-0000-0000-0000-000000000001';
const diniz='10101010-0000-0000-0000-000000000001';
const other='10101010-0000-0000-0000-000000000002';
const wrongUnit='10101010-0000-0000-0000-000000000003';
const sqlRole=await readFile(new URL('../directives/alfred/availability-read-role.sql',import.meta.url),'utf8');
const schema=`
  create table instrutores(id uuid,tenant_id uuid,nome text,active boolean,email text);
  create table aulas(tenant_id uuid,data date,instrutor_id uuid,nome_instrutor text,horario_inicio time,horario_fim time,sala text,status text);
  create table events(tenant_id uuid,date date,instructor_id uuid,start_time time,end_time time,room text,status text,type text);
  create table instrutor_rotinas(tenant_id uuid,instrutor_id uuid,janelas jsonb,pausas jsonb);
  create table feriados(tenant_id uuid,data date,ativo boolean);
  create table datas_bloqueadas(tenant_id uuid,data date,ativo boolean);
  create table dados_privados(tenant_id uuid,nota text);
  do $$ declare rel text; begin foreach rel in array array['instrutores','aulas','events','instrutor_rotinas','feriados','datas_bloqueadas','dados_privados']
  loop execute format('alter table public.%I enable row level security',rel);
  execute format('create policy open_example on public.%I for select to public using (true)',rel);
  end loop; end $$;
`;
const fixtures=`
  insert into instrutores values ('${diniz}','${alfredTenant}','Deivid Diniz',true,'private@example.invalid'),
      ('${other}','${alfredTenant}','Segundo Instrutor',true,null),('${wrongUnit}','${otherTenant}','Diniz de Outra Unidade',true,null);
  insert into aulas values ('${alfredTenant}','2027-01-09',null,' DEIVID DINIZ ','08:00','17:00','Sala A',null),
      ('${alfredTenant}','2027-01-16','${diniz}','Deivid Diniz','13:00','17:00','Sala A','agendada'),
      ('${alfredTenant}','2027-01-09','${diniz}','Deivid Diniz','09:00','10:00','Sala A','cancelada'),
      ('${otherTenant}','2027-01-30','${diniz}','Deivid Diniz','08:00','17:00','Sala A','agendada');
  insert into events values ('${alfredTenant}','2027-01-02','${diniz}','08:00','12:00',null,'agendado','ferias'),
      ('${alfredTenant}','2027-01-16','${other}','08:00','12:00','Sala A','agendado','treinamento'),
      ('${alfredTenant}','2027-01-29','${diniz}',null,null,null,'agendado','reuniao');
  insert into instrutor_rotinas values ('${alfredTenant}','${diniz}',
     '[{"dia":1,"inicio":"08:00","fim":"11:00"},{"dia":1,"inicio":"13:00","fim":"17:00"}]',
     '[{"dia":2,"inicio":"09:30","fim":"09:45","descricao":"nota privada"}]');
  insert into feriados values ('${alfredTenant}','2027-01-01',true);
  insert into datas_bloqueadas values ('${alfredTenant}','2027-01-23',true);
`;
async function setup(t,{seed=true,apply=true}={}) {
    const db=new PGlite();t.after(()=>db.close());
    await db.exec(schema);
    if(seed) await db.exec(fixtures);
    if(apply) await db.exec(sqlRole);
    return db;
}
async function callViaHttp(t,handler,query='',{auth=token,method='GET'}={}) {
    const server=createServer((inReq,outRes)=>{
        const url=new URL(inReq.url,'http://localhost');
        const q=Object.create(null);for(const [k,v] of url.searchParams) q[k]=Object.hasOwn(q,k)?[q[k],v]:v;
        handler({method:inReq.method,headers:inReq.headers,query:q},{
            setHeader:(...a)=>outRes.setHeader(...a),status(code){outRes.statusCode=code;return this;},
            json(v){outRes.setHeader('content-type','application/json');outRes.end(JSON.stringify(v));}
        });
    });
    await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(()=>new Promise(resolve=>server.close(resolve)));
    const r=await fetch('http://127.0.0.1:'+server.address().port+'/api/alfred-disponibilidade?'+query,
        {method,headers:auth===null?{}:{authorization:'Bearer '+auth}});
    return {status:r.status,body:await r.json(),cache:r.headers.get('cache-control')};
}
const example='instrutor=Diniz&inicio=2027-01-01&fim=2027-01-31&diaSemana=6';
test('HTTP + PostgreSQL: sábados, férias, aula legada, turno parcial, bloqueio e isolamento',async t=>{
    const db=await setup(t);
    await db.exec('set role eduplanner_alfred_read;');
    const handler=availabilityHandler({token,now:fixed,store:async p=>(await db.query(readAvailability,queryArgs(p))).rows[0]});
    const r=await callViaHttp(t,handler,example);
    assert.equal(r.status,200);
    assert.match(r.cache,/no-store/);
    assert.deepEqual(r.body.dias.map(d=>[d.data,...d.turnos.map(x=>x.status)]),[
        ['2027-01-02','ocupado','ocupado'],['2027-01-09','ocupado','ocupado'],
        ['2027-01-16','sem_conflito','ocupado'],['2027-01-23','ocupado','ocupado'],
        ['2027-01-30','sem_conflito','sem_conflito']
    ]);
    assert.deepEqual(r.body.dias[0].turnos[1].causas,['ferias']);
    assert.doesNotMatch(JSON.stringify(r.body),/private@example|Outra Unidade|nota privada/);
    const sala=await callViaHttp(t,handler,example+'&sala=Sala+A');
    assert.deepEqual(sala.body.dias[2].turnos[0].causas,['sala']);
    const unknown=await callViaHttp(t,handler,example+'&sala=Sala+desconhecida');
    assert.equal(unknown.status,404);
    const extra=await callViaHttp(t,handler,'instrutor=Diniz&inicio=2027-01-01&fim=2027-01-31');
    const dia=d=>extra.body.dias.find(x=>x.data===d);
    assert.deepEqual(dia('2027-01-01').turnos[0].causas,['feriado']);
    assert.deepEqual(dia('2027-01-04').turnos[0].causas,['pausa']);
    assert.deepEqual(dia('2027-01-05').turnos[0].causas,['pausa']);
    assert.deepEqual(dia('2027-01-29').turnos[1].causas,['evento']);
});
test('credencial rejeita escritas, colunas privadas e outro tenant mesmo com política aberta',async t=>{
    const db=await setup(t);
    await db.exec('set role eduplanner_alfred_read;');
    assert.deepEqual((await db.query('select distinct tenant_id::text from instrutores')).rows,[{tenant_id:alfredTenant}]);
    await assert.rejects(db.query('delete from aulas'),/permission denied/);
    await assert.rejects(db.query('select email from instrutores'),/permission denied/);
    await assert.rejects(db.query('select nota from dados_privados'),/permission denied/);
});
test('bloqueia as duas rotinas herdadas para Alfred e preserva o acesso da aplicação',async t=>{
    const db=await setup(t,{apply:false});
    await db.exec(`
      create role authenticated;
      create role outro_consumidor;
      create function public.get_current_tenant_id() returns uuid language sql stable security definer as
        'select null::uuid';
      create function public.import_update_course_transaction(uuid,uuid,jsonb,jsonb,jsonb,uuid)
        returns int language sql volatile security definer as 'select 1';
      create policy legacy_tenant_policy on public.aulas for select to public
        using (tenant_id=public.get_current_tenant_id());
    `);
    await db.exec(sqlRole);
    const permissions=await db.query(`
      select
        has_function_privilege('authenticated','public.get_current_tenant_id()','EXECUTE') as helper_app,
        has_function_privilege('outro_consumidor','public.import_update_course_transaction(uuid,uuid,jsonb,jsonb,jsonb,uuid)','EXECUTE') as writer_custom_role,
        has_function_privilege('eduplanner_alfred_read','public.get_current_tenant_id()','EXECUTE') as helper_alfred,
        has_function_privilege('eduplanner_alfred_read','public.import_update_course_transaction(uuid,uuid,jsonb,jsonb,jsonb,uuid)','EXECUTE') as writer_alfred
    `);
    assert.deepEqual(permissions.rows[0],{helper_app:true,writer_custom_role:true,helper_alfred:false,writer_alfred:false});
    await db.exec('set role eduplanner_alfred_read;');
    assert.equal((await db.query('select count(data)::int n from public.aulas')).rows[0].n,3);
    await assert.rejects(db.query('select public.import_update_course_transaction(null,null,null,null,null,null)'),/permission denied/);
});
test('preflight aborta se uma rotina pública privilegiada estiver herdada',async t=>{
    const db=await setup(t,{apply:false,seed:false});
    await db.exec("create function public.example_mutation() returns integer language sql volatile as 'select 1'");
    await assert.rejects(db.exec(sqlRole),/herdaria EXECUTE/);
    await db.exec('rollback');
    assert.equal((await db.query("select count(*)::int n from pg_roles where rolname='eduplanner_alfred_read'")).rows[0].n,0);
});
test('entrada inválida, token incorreto e método de escrita não acessam o banco',async t=>{
    const handler=availabilityHandler({token,now:fixed,store:()=>assert.fail('não consultar')});
    assert.equal((await callViaHttp(t,handler,example,{auth:null})).status,401);
    assert.equal((await callViaHttp(t,handler,example,{auth:'cd'.repeat(32)})).status,401);
    assert.equal((await callViaHttp(t,handler,example,{method:'POST'})).status,405);
    assert.equal((await callViaHttp(t,handler,example+'&tenant=outro')).status,400);
    assert.equal((await callViaHttp(t,handler,example+'&instrutor=Outro')).status,400);
    assert.equal((await callViaHttp(t,handler,example.replace('2027-01-31','2027-02-30'))).status,400);
    assert.equal((await callViaHttp(t,handler,example.replace('2027-01-31','2027-02-02'))).status,400);
});
test('sem credenciais ou em falha do banco, nunca responde que a vaga está livre',async t=>{
    assert.equal((await callViaHttp(t,unconfiguredRoute,example)).status,503);
    const handler=availabilityHandler({token,now:fixed,store:()=>{throw new Error('detalhe interno');}});
    const r=await callViaHttp(t,handler,example);
    assert.equal(r.status,503);assert.doesNotMatch(JSON.stringify(r.body),/detalhe interno/);
});
test('guard de identidade: cache por TTL, revalidação após o prazo e falha nunca cacheada',async ()=>{
    let calls=0,clock=1000;
    const ok={name:alfredAccount,privileged:false,allowed:true,routine_isolation:true};
    const tx=async()=>{calls++;return [ok];};
    const guard=identityGuard({ttlMs:60000,now:()=>clock});
    await guard(tx);assert.equal(calls,1);
    clock+=30000;await guard(tx);assert.equal(calls,1,'dentro do TTL não rescaneia o catálogo');
    clock+=30001;await guard(tx);assert.equal(calls,2,'após o TTL revalida');
    for (const bad of [{...ok,privileged:true},{...ok,allowed:false},{...ok,routine_isolation:false},{...ok,name:'postgres'}]) {
        const g=identityGuard({ttlMs:60000,now:()=>clock});
        const txBad=async()=>{calls++;return [bad];};
        await assert.rejects(g(txBad),/Identidade indevida/);
        const before=calls;
        await assert.rejects(g(txBad),/Identidade indevida/);
        assert.equal(calls,before+1,'falha de identidade não entra no cache');
    }
});
