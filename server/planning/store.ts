import postgres from 'postgres';
import { randomUUID } from 'node:crypto';
import { PlanningError, hash, equal, opaqueToken, pkce, uuidPattern } from './security.js';
import type { PlanningConfig } from './security.js';

export interface Actor { id: string; tenantId: string; role: string }
type Query = any;
export interface ProposalBuild { request: any; snapshot: any; presentation: any }
export function openPlanningDatabase(config: PlanningConfig) {
    return postgres(config.connection, { ssl: { rejectUnauthorized: true, ...(config.databaseCa ? { ca: config.databaseCa } : {}) }, max: 2, prepare: false,
        connect_timeout: 5, idle_timeout: 10, connection: { application_name: 'eduplanner-planning' } });
}
function canonical(value: any): string {
    if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
    if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
    return JSON.stringify(value);
}
export class PlanningStore {
    constructor(private db: Query, readonly config: PlanningConfig) {}
    async transaction<T>(callback: (tx: Query) => Promise<T>, readOnly = false, repeatableRead = false): Promise<T> {
        return this.db.begin(readOnly ? 'isolation level repeatable read read only' : repeatableRead ? 'isolation level repeatable read' : '', async (tx: Query) => {
            await tx`set local statement_timeout = '10000ms'`;
            await tx`set local lock_timeout = '3s'`;
            const [identity] = await tx`select current_user::text name,r.rolsuper or r.rolbypassrls or r.rolcreaterole or r.rolcreatedb or r.rolinherit
                or exists(select 1 from pg_roles p where (p.rolsuper or p.rolbypassrls or p.rolcreaterole or p.rolcreatedb) and pg_has_role(current_user,p.oid,'MEMBER')) privileged,
                pg_has_role(current_user,'authenticated','MEMBER') allowed from pg_roles r where r.rolname=current_user`;
            if (identity?.name !== 'eduplanner_planning_login' || identity.privileged !== false || identity.allowed !== true)
                throw new PlanningError(503, 'A identidade do serviço de planejamento está incorreta.');
            return callback(tx);
        });
    }
    async asActor<T>(tx: Query, id: string, callback: (actor: Actor) => Promise<T>): Promise<T> {
        if (!uuidPattern.test(id)) throw new PlanningError(401, 'Identidade inválida.', 'invalid_token');
        await tx`set local role authenticated`;
        await tx`select set_config('request.jwt.claim.sub',${id},true),set_config('request.jwt.claims',${JSON.stringify({ sub: id, role: 'authenticated' })},true)`;
        const [user] = await tx`select id,tenant_id,role::text,status::text from public.users where id=${id}::uuid`;
        if (!user || user.status !== 'active' || !['admin', 'editor', 'viewer'].includes(user.role))
            throw new PlanningError(403, 'Seu usuário não pode acessar este planejamento.', 'access_denied');
        const result = await callback({ id: user.id, tenantId: user.tenant_id, role: user.role });
        await tx`reset role`;
        await tx`select set_config('request.jwt.claim.sub','',true),set_config('request.jwt.claims','{}',true)`;
        return result;
    }
    async read<T>(id: string, callback: (tx: Query, actor: Actor) => Promise<T>) {
        return this.transaction(tx => this.asActor(tx, id, actor => callback(tx, actor)), true);
    }
    async client(id: string) {
        return this.transaction(async tx => {
            const [client] = await tx`select id,name,secret_hash,redirect_uris from eduplanner_planning_private.clients where id=${id} and active`;
            return client || null;
        }, true);
    }
    async beginAuthorization(client: any, input: { redirectUri: string; state: string; challenge: string; scopes: string[] }) {
        return this.transaction(async tx => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${`planning-oauth:${client.id}`},0))`;
            const [{ count }] = await tx`select count(*)::int count from eduplanner_planning_private.authorizations where client_id=${client.id} and expires_at>now()`;
            if (count >= 60) throw new PlanningError(429, 'Muitas solicitações de conexão. Aguarde alguns minutos.');
            const id = randomUUID();
            await tx`insert into eduplanner_planning_private.authorizations(id,client_id,redirect_uri,state,challenge,scopes,resource,expires_at)
                values(${id},${client.id},${input.redirectUri},${input.state},${input.challenge},${input.scopes},${this.config.resource},now()+interval '10 minutes')`;
            return id;
        });
    }
    authorizationVersion(row: any) { return hash(canonical({ id: row.id, client: row.client_id, name: row.name,
        redirect: row.redirect_uri, scopes: row.scopes, resource: row.resource, challenge: row.challenge })); }
    async authorization(id: string, actorId: string) {
        return this.transaction(async tx => {
            await this.asActor(tx, actorId, async actor => actor);
            const [row] = await tx`select a.*,c.name from eduplanner_planning_private.authorizations a join eduplanner_planning_private.clients c on c.id=a.client_id
                where a.id=${id}::uuid and a.expires_at>now() and a.used_at is null and a.actor_id is null and c.active`;
            if (!row) throw new PlanningError(410, 'Solicitação de conexão expirada ou já utilizada.');
            return { id, clientName: row.name, redirectOrigin: new URL(row.redirect_uri).origin, scopes: row.scopes,
                version: this.authorizationVersion(row) };
        }, true);
    }
    async decideAuthorization(id: string, actorId: string, version: string, approve: boolean) {
        return this.transaction(async tx => {
            const actor = await this.asActor(tx, actorId, async actor => actor);
            const [row] = await tx`select a.*,c.name from eduplanner_planning_private.authorizations a join eduplanner_planning_private.clients c on c.id=a.client_id
                where a.id=${id}::uuid and a.expires_at>now() and a.used_at is null and a.actor_id is null and c.active for update of a`;
            if (!row || !equal(this.authorizationVersion(row), version)) throw new PlanningError(409, 'Reabra e confira a solicitação de conexão.');
            const target = new URL(row.redirect_uri); target.searchParams.set('state', row.state);
            if (approve) {
                const code = opaqueToken();
                await tx`update eduplanner_planning_private.authorizations set actor_id=${actorId}::uuid,tenant_id=${actor.tenantId}::uuid,code_hash=${hash(code)},expires_at=now()+interval '1 minute' where id=${id}::uuid`;
                target.searchParams.set('code', code);
            } else {
                await tx`update eduplanner_planning_private.authorizations set used_at=now() where id=${id}::uuid`;
                target.searchParams.set('error', 'access_denied');
            }
            return { redirectTo: target.toString() };
        });
    }
    async mint(tx: Query, grantId: string, grantedScopes: string[]) {
        const access = opaqueToken(), refresh = opaqueToken();
        await tx`insert into eduplanner_planning_private.tokens(hash,grant_id,kind,expires_at) values
            (${hash(access)},${grantId}::uuid,'access',now()+interval '10 minutes'),
            (${hash(refresh)},${grantId}::uuid,'refresh',now()+interval '30 days')`;
        return { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: 600, scope: grantedScopes.join(' ') };
    }
    async exchangeCode(clientId: string, code: string, verifier: string, redirectUri: string) {
        return this.transaction(async tx => {
            const [row] = await tx`select * from eduplanner_planning_private.authorizations where code_hash=${hash(code)} for update`;
            if (!row || row.client_id !== clientId || row.redirect_uri !== redirectUri || row.resource !== this.config.resource
                || !row.actor_id || !equal(row.challenge, pkce(verifier))) return null;
            if (row.used_at) {
                if (row.grant_id) await tx`update eduplanner_planning_private.grants set revoked_at=now() where id=${row.grant_id}::uuid`;
                return null;
            }
            const [valid] = await tx`select 1 from eduplanner_planning_private.authorizations where id=${row.id}::uuid and expires_at>now()`;
            if (!valid) return null;
            const actor = await this.asActor(tx, row.actor_id, async actor => actor);
            if (actor.tenantId !== row.tenant_id) throw new PlanningError(403, 'Sua unidade mudou. Autorize uma nova conexão.', 'access_denied');
            const grant = randomUUID();
            await tx`insert into eduplanner_planning_private.grants(id,actor_id,tenant_id,client_id,resource,scopes) values
                (${grant},${row.actor_id}::uuid,${actor.tenantId}::uuid,${clientId},${this.config.resource},${row.scopes})`;
            await tx`update eduplanner_planning_private.authorizations set used_at=now(),grant_id=${grant}::uuid where id=${row.id}::uuid`;
            return this.mint(tx, grant, row.scopes);
        });
    }
    async refresh(clientId: string, token: string, requestedScopes?: string[]) {
        return this.transaction(async tx => {
            const [row] = await tx`select t.*,g.actor_id,g.tenant_id,g.scopes,g.client_id,g.revoked_at,g.resource from eduplanner_planning_private.tokens t
                join eduplanner_planning_private.grants g on g.id=t.grant_id where t.hash=${hash(token)} and t.kind='refresh' for update of t,g`;
            if (!row || row.client_id !== clientId || row.resource !== this.config.resource || row.revoked_at) return null;
            if (requestedScopes && [...new Set(requestedScopes)].sort().join(' ') !== [...row.scopes].sort().join(' '))
                throw new PlanningError(400, 'Reconecte para alterar as permissões.', 'invalid_scope');
            if (row.used_at) { await tx`update eduplanner_planning_private.grants set revoked_at=now() where id=${row.grant_id}::uuid`; return null; }
            const [valid] = await tx`select 1 from eduplanner_planning_private.tokens where hash=${hash(token)} and expires_at>now()`;
            if (!valid) return null;
            const actor = await this.asActor(tx, row.actor_id, async actor => actor);
            if (actor.tenantId !== row.tenant_id) throw new PlanningError(403, 'Sua unidade mudou. Autorize uma nova conexão.', 'access_denied');
            await tx`update eduplanner_planning_private.tokens set used_at=now() where hash=${hash(token)}`;
            return this.mint(tx, row.grant_id, row.scopes);
        });
    }
    async access(token: string) {
        return this.transaction(async tx => {
            const [row] = await tx`select g.actor_id,g.tenant_id,g.scopes,g.client_id,g.id from eduplanner_planning_private.tokens t
                join eduplanner_planning_private.grants g on g.id=t.grant_id join eduplanner_planning_private.clients c on c.id=g.client_id
                where t.hash=${hash(token)} and t.kind='access' and t.expires_at>now() and g.revoked_at is null and c.active and g.resource=${this.config.resource}`;
            if (!row) throw new PlanningError(401, 'Conexão expirada ou revogada.', 'invalid_token');
            const actor = await this.asActor(tx, row.actor_id, async actor => actor);
            if (actor.tenantId !== row.tenant_id) throw new PlanningError(403, 'Sua unidade mudou. Autorize uma nova conexão.', 'access_denied');
            return { actorId: row.actor_id as string, scopes: row.scopes as string[], clientId: row.client_id as string };
        }, true);
    }
    async revokeToken(clientId: string, token: string) {
        await this.transaction(async tx => { await tx`update eduplanner_planning_private.grants set revoked_at=now() where client_id=${clientId}
            and id in(select grant_id from eduplanner_planning_private.tokens where hash=${hash(token)})`; });
    }
    async connections(actorId: string) {
        return this.transaction(async tx => {
            await this.asActor(tx, actorId, async actor => actor);
            return tx`select g.id,c.name,g.created_at,g.revoked_at from eduplanner_planning_private.grants g
                join eduplanner_planning_private.clients c on c.id=g.client_id where g.actor_id=${actorId}::uuid order by g.created_at desc limit 100`;
        }, true);
    }
    async revokeConnection(actorId: string, id: string) {
        await this.transaction(async tx => {
            await this.asActor(tx, actorId, async actor => actor);
            await tx`update eduplanner_planning_private.grants set revoked_at=now() where id=${id}::uuid and actor_id=${actorId}::uuid`;
        });
        return { revoked: true };
    }
    async saveProposal(actorId: string, build: (tx: Query, actor: Actor, id: string) => Promise<ProposalBuild>) {
        return this.transaction(async tx => {
            await tx`select pg_advisory_xact_lock(hashtextextended(${`planning-proposals:${actorId}`},0))`;
            const [{ count }] = await tx`select count(*)::int count from eduplanner_planning_private.proposals where actor_id=${actorId}::uuid and created_at>now()-interval '1 day'`;
            if (count >= 100) throw new PlanningError(429, 'Limite de propostas atingido. Aguarde ou reutilize uma proposta existente.');
            const id = randomUUID(); let tenant = '';
            const proposal = await this.asActor(tx, actorId, async actor => { tenant = actor.tenantId; return build(tx, actor, id); });
            const version = hash(canonical(proposal));
            await tx`insert into eduplanner_planning_private.proposals(id,actor_id,tenant_id,request,snapshot,presentation,version,expires_at)
                values(${id},${actorId}::uuid,${tenant}::uuid,${tx.json(proposal.request)},${proposal.snapshot ? tx.json(proposal.snapshot) : null},
                ${tx.json(proposal.presentation)},${version},now()+interval '1 hour')`;
            return { id, version, ...proposal.presentation, status: 'pending', reviewUrl: `${this.config.origin}/integracoes/planejamento?proposal=${id}` };
        }, false, true);
    }
    async proposal(actorId: string, id: string) {
        return this.transaction(async tx => {
            const actor = await this.asActor(tx, actorId, async actor => actor);
            const [row] = await tx`select id,version,presentation,expires_at,applied_at,result,expires_at<=now() expired
                from eduplanner_planning_private.proposals where id=${id}::uuid and actor_id=${actorId}::uuid and tenant_id=${actor.tenantId}::uuid`;
            if (!row) throw new PlanningError(404, 'Proposta não encontrada para este usuário e unidade.');
            return { ...row.presentation, id: row.id, version: row.version, expiresAt: row.expires_at,
                status: row.applied_at ? 'created' : row.expired ? 'expired' : 'pending', result: row.result,
                canCreate: ['admin', 'editor'].includes(actor.role) && !row.expired && !row.applied_at && row.presentation.missingMinutes === 0 };
        }, true);
    }
    async confirm(actorId: string, id: string, version: string,
        revalidate: (tx: Query, actor: Actor, request: any) => Promise<void>) {
        return this.transaction(async tx => {
            const [row] = await tx`select *,expires_at<=now() expired from eduplanner_planning_private.proposals
                where id=${id}::uuid and actor_id=${actorId}::uuid for update`;
            if (!row || !equal(row.version, version)) throw new PlanningError(409, 'Reabra e confira a versão exata da proposta.');
            const actor = await this.asActor(tx, actorId, async actor => actor);
            if (row.tenant_id !== actor.tenantId) throw new PlanningError(403, 'A proposta pertence a outra unidade.');
            if (row.result && row.applied_at) return row.result;
            if (row.expired || !row.snapshot || row.presentation.missingMinutes !== 0) throw new PlanningError(409, 'Gere uma nova proposta completa antes de confirmar.');
            const result = await this.asActor(tx, actorId, async actor => {
                if (!['admin', 'editor'].includes(actor.role)) throw new PlanningError(403, 'A criação exige acesso de administrador ou editor.');
                await revalidate(tx, actor, row.request);
                const [response] = await tx`select public.conferir_cronograma_equipe(${tx.json(row.request)},true,${tx.json(row.snapshot)}) result`;
                if (response?.result?.applied !== true || response.result.turmaId !== id || response.result.count !== row.request.aulas.length)
                    throw new PlanningError(503, 'Resposta de criação incompleta; operação revertida.');
                return { applied: true, turmaId: id, count: response.result.count };
            });
            await tx`update eduplanner_planning_private.proposals set applied_at=now(),result=${tx.json(result)} where id=${id}::uuid`;
            return result;
        });
    }
}
