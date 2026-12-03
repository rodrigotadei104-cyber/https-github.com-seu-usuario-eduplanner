import assert from 'node:assert/strict';
import { build } from 'esbuild';
import postgres from 'postgres';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { resolve, join, dirname, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

// Every database connection below is loopback to a stopped, disposable cluster.
// The Auth provider is explicitly simulated; no Supabase account is contacted.
const database = 'eduplanner_mcp_integration_test', port = 55439;
const cluster = resolve('.tmp/turma-change-postgres'), bin = dirname(process.env.EDUPLANNER_TEST_POSTGRES || 'C:/Program Files/PostgreSQL/18/bin/postgres.exe');
assert.ok(cluster.startsWith(resolve('.tmp') + sep) && existsSync(join(cluster, 'PG_VERSION')) && !existsSync(join(cluster, 'postmaster.pid')));
const run = (name, args) => {
    const result = spawnSync(join(bin, name), args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, ...(name === 'pg_ctl.exe' ? { stdio: 'ignore' } : {}) });
    if (result.status !== 0) throw new Error(`${name}: ${(result.stderr || result.stdout || result.error?.message || 'falha').slice(-3500)}`);
    return result;
};
const adminArgs = ['-X', '-h', '127.0.0.1', '-p', String(port), '-U', 'postgres'];
const temp = mkdtempSync(resolve('.tmp/mcp-integration-'));
let started = false, created = false, admin, pool, server, browserScript, browserCss, stopFixture;
try {
    run('pg_ctl.exe', ['-D', cluster, '-l', join(temp, 'postgres.log'), '-o', `-p ${port} -h 127.0.0.1`, '-w', 'start']); started = true;
    assert.equal(run('psql.exe', [...adminArgs, '-d', 'postgres', '-Atc', `select 1 from pg_database where datname='${database}'`]).stdout.trim(), '', 'Never reuse an existing database');
    run('psql.exe', [...adminArgs, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `create database ${database}`]); created = true;
    let fixture = readFileSync('scripts/test_turma_changes.sql', 'utf8');
    const oldUid = "$$ select nullif(current_setting('test.user_id', true), '')::uuid $$;";
    assert.ok(fixture.includes(oldUid) && fixture.match(/^rollback;$/gm)?.length === 1);
    fixture = fixture.replaceAll('eduplanner_turma_changes_test', database)
        .replace(oldUid, () => "$$ select coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),nullif(current_setting('test.user_id',true),''))::uuid $$;")
        .replace(/^\\ir (.+)$/gm, (_, p) => `\\i '${resolve('scripts', p).replaceAll('\\', '/')}'`)
        .replace(/^rollback;$/m, 'commit;');
    writeFileSync(join(temp, 'schema.sql'), fixture);
    run('psql.exe', [...adminArgs, '-d', database, '-q', '-v', 'ON_ERROR_STOP=1', '-f', join(temp, 'schema.sql')]);
    await build({ stdin: { contents: "export * from './server/planning/http'; export * from './server/planning/security'; export * from './server/planning/store'; export * from './server/planning/service'; export * from './server/planning/oauth'; export * from './server/planning/mcp';", resolveDir: process.cwd() },
        outfile: join(temp, 'server.mjs'), bundle: true, packages: 'external', format: 'esm', platform: 'node' });
    const api = await import(pathToFileURL(join(temp, 'server.mjs')));
    const environment = { EDUPLANNER_MCP_ENABLED: 'true', EDUPLANNER_MCP_ORIGIN: 'https://planner.invalid',
        EDUPLANNER_MCP_DB_URL: 'postgresql://eduplanner_planning_login:fixture@pool.invalid/postgres',
        VITE_SUPABASE_URL: 'https://auth.invalid', VITE_SUPABASE_ANON_KEY: 'sb_publishable_fixture' };
    assert.ok(api.configuration(environment));
    assert.equal(api.configuration({ ...environment, EDUPLANNER_MCP_ENABLED: undefined }), null);
    assert.equal(api.configuration({ ...environment, EDUPLANNER_MCP_ORIGIN: 'http://planner.invalid' }), null);
    assert.equal(api.configuration({ ...environment, EDUPLANNER_MCP_DB_CA: 'invalid certificate' }), null);
    assert.equal(api.configuration({ ...environment, EDUPLANNER_MCP_DB_URL: 'postgresql://postgres:fixture@pool.invalid/postgres' }), null);
    assert.equal(api.configuration({ ...environment, VITE_SUPABASE_ANON_KEY: 'sb_secret_fixture' }), null);
    admin = postgres(`postgresql://postgres@127.0.0.1:${port}/${database}`, { ssl: false, max: 1 });
    pool = postgres(`postgresql://eduplanner_planning_login@127.0.0.1:${port}/${database}`, { ssl: false, prepare: false, max: 4 });
    const adminId = '00000000-0000-0000-0000-000000000001', viewerId = '00000000-0000-0000-0000-000000000002';
    const courseId = '80000000-0000-0000-0000-000000000001', subjectA = '81000000-0000-0000-0000-000000000001', subjectB = '81000000-0000-0000-0000-000000000002';
    const one = '20000000-0000-0000-0000-000000000001', two = '20000000-0000-0000-0000-000000000002';
    await admin`update public.catalogo_cursos set carga_total_horas=40 where id=${courseId}`;
    await admin`update public.disciplinas_curso set carga_horas=20 where curso_id=${courseId}`;
    const clientSecret = 'local-test-only-secret', redirectUri = 'https://chatgpt.com/fixture/callback';
    await admin`insert into eduplanner_planning_private.clients(id,name,secret_hash,redirect_uris) values
        ('fixture-chatgpt','ChatGPT de teste',${api.hash(clientSecret)},${admin.json([redirectUri])}),
        ('fixture-claude','Claude de teste',null,${admin.json(['https://claude.ai/fixture/callback'])})`;
    const config = { origin: '', resource: '', supabaseUrl: 'https://fixture-auth.invalid', publishableKey: 'fixture-key', connection: '', enabled: true, allowedOrigins: [] };
    const store = new api.PlanningStore(pool, config), service = new api.PlanningService(store);
    await assert.rejects(new api.PlanningStore(admin, config).read(adminId, async () => true), /identidade/);
    let authCalls = 0;
    const fakeAuth = async (url, options) => {
        assert.equal(url, `${config.supabaseUrl}/auth/v1/user`); authCalls++;
        const users = { 'Bearer local-admin': adminId, 'Bearer local-viewer': viewerId };
        const id = users[options.headers.Authorization];
        return new Response(JSON.stringify(id ? { id, is_anonymous: false } : {}), { status: id ? 200 : 401 });
    };
    server = createServer((req, res) => {
        const url = new URL(req.url, config.origin || 'http://127.0.0.1');
        if (url.pathname === '/api/planejamento') return void api.appHandler(config, store, fakeAuth)(req, res);
        if (url.pathname === '/api/planejamento-mcp') return void api.mcpHandler(config, store)(req, res);
        if (url.pathname === '/api/planejamento-oauth') return void api.oauthHandler(config, store)(req, res);
        if (url.pathname === '/disabled') return void api.mcpHandler(null, null)(req, res);
        if (stopFixture && req.method === 'POST' && url.pathname === '/fixture-stop') { res.end('Stopping disposable fixture'); stopFixture(); return; }
        if (browserScript && url.pathname === '/integracoes/planejamento') { res.writeHead(200, { 'Content-Type': 'text/html' });
            return res.end('<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><body class="overflow-hidden"><div id="root"></div><script type="module" src="/fixture.js"></script></body></html>'); }
        if (browserScript && url.pathname === '/fixture.js') { res.writeHead(200, { 'Content-Type': 'application/javascript' }); return res.end(browserScript); }
        if (browserCss && url.pathname === '/fixture.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end(browserCss); }
        res.writeHead(404); res.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    config.origin = `http://127.0.0.1:${server.address().port}`; config.resource = `${config.origin}/api/planejamento-mcp`;
    config.allowedOrigins = [config.origin, 'https://chatgpt.com', 'https://claude.ai'];
    const app = async (data, session = 'local-admin', origin = config.origin) => {
        const response = await fetch(`${config.origin}/api/planejamento`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: `Bearer ${session}` }, body: JSON.stringify(data) });
        return { status: response.status, data: await response.json() };
    };
    const form = async data => {
        const response = await fetch(`${config.origin}/api/planejamento-oauth?operation=token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(data) });
        return { status: response.status, data: await response.json() };
    };
    const begin = async (scope = 'planning:read planning:propose') => {
        const verifier = 'v'.repeat(64), state = 'local-csrf-state-123456';
        const query = new URLSearchParams({ operation: 'authorize', response_type: 'code', client_id: 'fixture-chatgpt', redirect_uri: redirectUri,
            state, code_challenge: api.pkce(verifier), code_challenge_method: 'S256', resource: config.resource, scope });
        const response = await fetch(`${config.origin}/api/planejamento-oauth?${query}`, { redirect: 'manual' });
        assert.equal(response.status, 302);
        const id = new URL(response.headers.get('location')).searchParams.get('authorization');
        const details = await app({ action: 'authorization', id }); assert.equal(details.status, 200);
        assert.equal(details.data.clientName, 'ChatGPT de teste');
        return { id, verifier, state, version: details.data.version };
    };
    const connect = async (scope, session = 'local-admin') => {
        const pending = await begin(scope), allowed = await app({ action: 'decideAuthorization', id: pending.id, version: pending.version, approve: true }, session);
        assert.equal(allowed.status, 200);
        const callback = new URL(allowed.data.redirectTo); assert.equal(callback.searchParams.get('state'), pending.state);
        const fields = { grant_type: 'authorization_code', client_id: 'fixture-chatgpt', client_secret: clientSecret,
            code: callback.searchParams.get('code'), code_verifier: pending.verifier, redirect_uri: redirectUri, resource: config.resource };
        return { pending, fields };
    };
    assert.equal((await fetch(`${config.origin}/disabled`)).status, 404);
    assert.equal((await fetch(`${config.origin}/api/planejamento-mcp`)).status, 401);
    const challenge = (await fetch(`${config.origin}/api/planejamento-mcp`)).headers.get('www-authenticate'); assert.match(challenge, /resource_metadata/);
    const metadata = await (await fetch(`${config.origin}/api/planejamento-oauth?operation=metadata`)).json();
    assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']); assert.equal(metadata.registration_endpoint, undefined);
    const beforeAuthCalls = authCalls;
    assert.equal((await app({ action: 'connections' }, 'local-admin', 'https://attacker.invalid')).status, 403); assert.equal(authCalls, beforeAuthCalls);
    const denied = await begin(); const refusal = await app({ action: 'decideAuthorization', id: denied.id, version: denied.version, approve: false });
    assert.equal(new URL(refusal.data.redirectTo).searchParams.get('error'), 'access_denied');
    assert.equal((await app({ action: 'authorization', id: denied.id })).status, 410);
    const initial = await connect();
    assert.equal((await form({ ...initial.fields, code_verifier: 'x'.repeat(64) })).status, 400);
    assert.equal((await form({ ...initial.fields, resource: 'https://wrong.invalid/mcp' })).status, 400);
    assert.equal((await form({ ...initial.fields, redirect_uri: 'https://attacker.invalid' })).status, 400);
    assert.equal((await form({ ...initial.fields, client_secret: 'wrong' })).status, 401);
    const redeemed = await form(initial.fields); assert.equal(redeemed.status, 200); assert.equal(redeemed.data.access_token.length, 43);
    assert.ok(await store.access(redeemed.data.access_token));
    assert.equal((await form(initial.fields)).status, 400); await assert.rejects(store.access(redeemed.data.access_token), /revogada/);
    const current = await connect(), issued = await form(current.fields), token = issued.data.access_token;
    await admin`update public.users set tenant_id='10000000-0000-0000-0000-000000000002' where id=${adminId}`;
    await assert.rejects(store.access(token), /unidade mudou/);
    await admin`update public.users set tenant_id='10000000-0000-0000-0000-000000000001' where id=${adminId}`;
    let rpcId = 0;
    const rpc = async (method, params = {}, bearer = token, origin) => {
        const response = await fetch(config.resource, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': '2025-11-25', Authorization: `Bearer ${bearer}`, ...(origin ? { Origin: origin } : {}) },
            body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }) });
        return { status: response.status, data: await response.json() };
    };
    const initialized = await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'local-integration-test', version: '1' } });
    assert.equal(initialized.status, 200); assert.equal(initialized.data.result.serverInfo.name, 'eduplanner-planejamento');
    assert.equal((await rpc('tools/list', {}, token, 'https://attacker.invalid')).status, 403);
    const listed = await rpc('tools/list'); assert.equal(listed.status, 200); assert.equal(listed.data.result.tools.length, 5);
    assert.ok(!listed.data.result.tools.some(t => /confirm|criar|sql|execut/i.test(t.name)));
    const courses = await rpc('tools/call', { name: 'buscar_cursos', arguments: {} });
    assert.ok(courses.data.result.structuredContent.cursos.every(c => c.id !== '80000000-0000-0000-0000-000000000002'));
    assert.equal((await app({ action: 'connections' }, token)).status, 401, 'An MCP token cannot authenticate an approval');
    assert.equal((await rpc('tools/call', { name: 'confirmar_proposta', arguments: {} })).data.error?.code, -32602);
    const today = api.saoPauloNow(), start = new Date(today); start.setDate(start.getDate() + 10);
    const key = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const later = n => { const d = new Date(start); d.setDate(d.getDate() + n); return key(d); };
    const windows = [1, 2, 3, 4, 5].map(dia => ({ dia, inicio: '08:00', fim: '12:00' }));
    const args = { cursoId: courseId, instrutores: [one, two], permitidos: { [subjectA]: [one], [subjectB]: [two] },
        numero: 'MCP-40', sala: 'Sala MCP', procurarAPartir: key(start), terminarAte: later(30), janelas: { [one]: windows, [two]: windows } };
    const proposed = await rpc('tools/call', { name: 'propor_cronograma', arguments: args });
    assert.equal(proposed.data.result.isError, undefined, JSON.stringify(proposed.data));
    const proposal = proposed.data.result.structuredContent;
    assert.equal(proposal.requiredMinutes, 2000); assert.equal(proposal.missingMinutes, 0); assert.equal(proposal.status, 'pending');
    assert.ok(proposal.instrutores.every(i => i.minutes === 1000));
    assert.equal((await admin`select count(*)::int n from public.turmas where id=${proposal.id}`).at(0).n, 0);
    assert.equal((await app({ action: 'proposal', id: proposal.id }, 'local-viewer')).status, 404);
    assert.equal((await app({ action: 'confirmProposal', id: proposal.id, version: '0'.repeat(64) })).status, 409);
    const first = proposal.aulas[0];
    await admin`insert into public.events(id,tenant_id,instructor_id,name,date,start_time,end_time,type,status) values
        (gen_random_uuid(),'10000000-0000-0000-0000-000000000001',${first.instrutorId},'Conflito novo MCP',${first.data},${first.inicio},${first.fim},'outro','agendado')`;
    assert.equal((await app({ action: 'confirmProposal', id: proposal.id, version: proposal.version })).status, 409);
    assert.equal((await admin`select count(*)::int n from public.turmas where id=${proposal.id}`).at(0).n, 0);
    await admin`delete from public.events where name='Conflito novo MCP'`;
    const confirmed = await app({ action: 'confirmProposal', id: proposal.id, version: proposal.version });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed)); assert.equal(confirmed.data.turmaId, proposal.id);
    assert.deepEqual((await app({ action: 'confirmProposal', id: proposal.id, version: proposal.version })).data, confirmed.data);
    assert.equal((await admin`select count(*)::int n from public.audit_logs where entity_id=${proposal.id}`).at(0).n, 1);
    const lessons = await admin`select count(*)::int n,sum(carga_horaria_materia) horas,count(distinct instrutor_id)::int pessoas from public.aulas where turma_id=${proposal.id}`;
    assert.equal(lessons[0].n, proposal.aulas.length); assert.equal(Number(lessons[0].horas), 40); assert.equal(lessons[0].pessoas, 2);
    assert.equal((await app({ action: 'proposal', id: proposal.id })).data.status, 'created');
    const restricted = await connect('planning:read'), restrictedToken = (await form(restricted.fields)).data.access_token;
    assert.equal((await rpc('tools/call', { name: 'propor_cronograma', arguments: args }, restrictedToken)).data.result.isError, true);
    const viewerConnection = await connect(undefined, 'local-viewer'), viewerToken = (await form(viewerConnection.fields)).data.access_token;
    const viewerDraft = (await rpc('tools/call', { name: 'propor_cronograma', arguments: { ...args, numero: 'VIEWER', procurarAPartir: later(35), terminarAte: later(65) } }, viewerToken)).data.result.structuredContent;
    assert.equal((await app({ action: 'confirmProposal', id: viewerDraft.id, version: viewerDraft.version }, 'local-viewer')).status, 403);
    const failure = await service.propose(adminId, { ...args, numero: 'MCP-FALHA', procurarAPartir: later(35), terminarAte: later(65) });
    await admin.unsafe(`create function public.fixture_mcp_fail() returns trigger language plpgsql as $$ begin if new.numero_turma='MCP-FALHA' and new.disciplina_id='${subjectB}' then raise exception 'Falha de armazenamento simulada'; end if; return new; end $$;
        create trigger fixture_mcp_fail before insert on public.aulas for each row execute function public.fixture_mcp_fail()`);
    assert.equal((await app({ action: 'confirmProposal', id: failure.id, version: failure.version })).status, 409);
    assert.equal((await admin`select count(*)::int n from public.turmas where id=${failure.id}`).at(0).n, 0);
    assert.equal((await admin`select count(*)::int n from public.aulas where turma_id=${failure.id}`).at(0).n, 0);
    assert.equal((await store.proposal(adminId, failure.id)).status, 'pending');
    await admin.unsafe('drop trigger fixture_mcp_fail on public.aulas; drop function public.fixture_mcp_fail()');
    const competing = await Promise.all(['MCP-CONCORRENTE-A', 'MCP-CONCORRENTE-B'].map(numero => service.propose(adminId, { ...args, numero, sala: 'Sala Concorrente', procurarAPartir: later(35), terminarAte: later(65) })));
    const competingResults = await Promise.all(competing.map(p => app({ action: 'confirmProposal', id: p.id, version: p.version })));
    assert.deepEqual(competingResults.map(r => r.status).sort(), [200, 409]);
    const refresh = await form({ grant_type: 'refresh_token', client_id: 'fixture-chatgpt', client_secret: clientSecret, refresh_token: issued.data.refresh_token,
        resource: config.resource, scope: 'planning:read planning:propose' });
    assert.equal(refresh.status, 200);
    assert.equal((await form({ grant_type: 'refresh_token', client_id: 'fixture-chatgpt', client_secret: clientSecret, refresh_token: issued.data.refresh_token, resource: config.resource })).status, 400);
    await assert.rejects(store.access(refresh.data.access_token), /revogada/);
    const [connections] = (await app({ action: 'connections' })).data;
    await app({ action: 'revokeConnection', id: connections.id });
    const stored = await admin`select hash from eduplanner_planning_private.tokens`;
    assert.ok(stored.every(r => /^[a-f0-9]{64}$/.test(r.hash) && r.hash !== token));
    console.log('OK: HTTP → OAuth PKCE → MCP oficial → RLS → proposta 40h → aprovação autenticada → turma/aulas/auditoria; replay, revogação, isolamento, viewer, conflito novo, rollback integral, repetição e concorrência. Auth externo simulado; nenhum acesso à produção.');
    if (process.argv.includes('--serve')) {
        const review = await service.propose(adminId, { ...args, numero: 'LOCAL-REVIEW', sala: 'Sala de revisão local', procurarAPartir: later(90), terminarAte: later(120) });
        const built = await build({ stdin: { contents: "import React from 'react'; import {createRoot} from 'react-dom/client'; import App from './components/PlanningIntegrationApp'; createRoot(document.getElementById('root')).render(<><div style={{background:'#fef3c7',padding:4,textAlign:'center',position:'fixed',top:0,left:0,right:0,zIndex:50}}>Validação local · dados fictícios · sem acesso à produção</div><App/></>);", resolveDir: process.cwd(), loader: 'tsx' },
            bundle: true, write: false, format: 'esm', platform: 'browser', plugins: [{ name: 'offline-auth-fixture', setup(build) {
                build.onResolve({ filter: /lib\/supabase$/ }, args => ({ path: args.path, namespace: 'fixture' }));
                build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `const session={access_token:'local-admin',user:{id:'${adminId}',email:'admin@teste-local.invalid'}}; export const supabase={auth:{getSession:async()=>({data:{session}}),onAuthStateChange:cb=>{queueMicrotask(()=>cb('INITIAL_SESSION',session));return {data:{subscription:{unsubscribe(){}}}}}}};`, loader: 'js' }));
            } }] });
        browserScript = built.outputFiles[0].text;
        const css = readdirSync('dist/assets').find(name => name.endsWith('.css')); assert.ok(css, 'Run npm run build before --serve');
        browserCss = readFileSync(join('dist/assets', css));
        console.log(`LOCAL_REVIEW_URL=${config.origin}/integracoes/planejamento?proposal=${review.id}`);
        console.log(`LOCAL_STOP_URL=${config.origin}/fixture-stop (POST)`);
        await new Promise(resolve => { stopFixture = resolve; process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
    }
} finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await pool?.end({ timeout: 2 }); await admin?.end({ timeout: 2 });
    try {
        if (created) {
            run('psql.exe', [...adminArgs, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', `drop database ${database}`]);
            run('psql.exe', [...adminArgs, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', 'drop role if exists eduplanner_planning_login; drop role if exists authenticated; drop role if exists anon;']);
        }
    } finally { if (started) run('pg_ctl.exe', ['-D', cluster, '-m', 'fast', '-w', 'stop']); }
}
