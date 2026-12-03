import type { ServerResponse } from 'node:http';
import type { PlanningConfig } from './security.js';
import { PlanningError, scopes, equal, hash, assertOrigin } from './security.js';
import type { PlanningStore } from './store.js';
import { json, body, fail } from './http.js';
import type { Request } from './http.js';

function required(value: unknown, max = 2048): string {
    if (typeof value !== 'string' || !value || value.length > max) throw new PlanningError(400, 'Parâmetro OAuth inválido.');
    return value;
}
async function clientCredentials(req: Request, data: any, store: PlanningStore) {
    let id = data.client_id, secret = data.client_secret;
    if (req.headers.authorization) {
        if (secret !== undefined || !/^Basic [A-Za-z0-9+/]+=*$/.test(req.headers.authorization) || req.headers.authorization.length > 2048)
            throw new PlanningError(401, 'Autenticação do cliente inválida.', 'invalid_client');
        const value = Buffer.from(req.headers.authorization.slice(6), 'base64').toString('utf8'), separator = value.indexOf(':');
        if (separator < 0) throw new PlanningError(401, 'Autenticação do cliente inválida.', 'invalid_client');
        const decodedId = decodeURIComponent(value.slice(0, separator).replace(/\+/g, ' '));
        if (id && id !== decodedId) throw new PlanningError(401, 'Cliente divergente.', 'invalid_client');
        id = decodedId; secret = decodeURIComponent(value.slice(separator + 1).replace(/\+/g, ' '));
    }
    const client = await store.client(required(id, 160));
    if (!client || (client.secret_hash ? typeof secret !== 'string' || !equal(client.secret_hash, hash(secret)) : secret !== undefined && secret !== ''))
        throw new PlanningError(401, 'Cliente não autorizado.', 'invalid_client');
    return client;
}
export function oauthHandler(config: PlanningConfig | null, store: PlanningStore | null) {
    return async (req: Request, res: ServerResponse) => {
        if (!config || !store) return json(res, 404, { message: 'Integração não habilitada.' });
        try {
            assertOrigin(req.headers.origin, config);
            const url = new URL(req.url || '/', config.origin);
            const operation = url.searchParams.get('operation');
            const endpoint = (operation: string) => `${config.origin}/api/planejamento-oauth?operation=${operation}`;
            if (operation === 'resource' && req.method === 'GET') return json(res, 200, {
                resource: config.resource, authorization_servers: [config.origin], scopes_supported: [...scopes],
                bearer_methods_supported: ['header'], resource_name: 'Planejamento do EduPlanner' });
            if (operation === 'metadata' && req.method === 'GET') return json(res, 200, {
                issuer: config.origin, authorization_endpoint: endpoint('authorize'), token_endpoint: endpoint('token'),
                revocation_endpoint: endpoint('revoke'), response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
                token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
                code_challenge_methods_supported: ['S256'], scopes_supported: [...scopes], authorization_response_iss_parameter_supported: false });
            if (operation === 'authorize' && req.method === 'GET') {
                for (const key of ['client_id', 'response_type', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource'])
                    if (url.searchParams.getAll(key).length > 1) throw new PlanningError(400, 'Parâmetro OAuth repetido.');
                const client = await store.client(required(url.searchParams.get('client_id'), 160));
                const redirectUri = required(url.searchParams.get('redirect_uri'));
                if (!client || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri))
                    throw new PlanningError(400, 'Cliente ou retorno não autorizado.', 'invalid_client');
                const redirect = new URL(redirectUri);
                if (redirect.protocol !== 'https:' || redirect.username || redirect.password || redirect.hash) throw new PlanningError(400, 'Retorno OAuth inválido.');
                if (url.searchParams.get('response_type') !== 'code' || url.searchParams.get('code_challenge_method') !== 'S256')
                    throw new PlanningError(400, 'Use authorization code com PKCE S256.');
                const challenge = required(url.searchParams.get('code_challenge'), 43);
                if (!/^[A-Za-z0-9_-]{43}$/.test(challenge)) throw new PlanningError(400, 'PKCE inválido.');
                if (url.searchParams.get('resource') !== config.resource) throw new PlanningError(400, 'Recurso OAuth inválido.', 'invalid_target');
                const requested = (url.searchParams.get('scope') || scopes.join(' ')).split(' ').filter(Boolean);
                if (!requested.length || requested.some(s => !(scopes as readonly string[]).includes(s))) throw new PlanningError(400, 'Permissão OAuth inválida.', 'invalid_scope');
                const id = await store.beginAuthorization(client, { redirectUri, challenge, state: required(url.searchParams.get('state')),
                    scopes: [...new Set(requested)] });
                res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer');
                res.statusCode = 302; res.setHeader('Location', `${config.origin}/integracoes/planejamento?authorization=${id}`); return res.end();
            }
            if (req.method !== 'POST' || !['token', 'revoke'].includes(operation || '')) return json(res, 404, { message: 'Endpoint OAuth não encontrado.' });
            const data = await body(req, true), client = await clientCredentials(req, data, store);
            if (operation === 'revoke') { await store.revokeToken(client.id, required(data.token, 512)); return json(res, 200, {}); }
            if (data.resource !== config.resource) throw new PlanningError(400, 'Recurso OAuth inválido.', 'invalid_target');
            let result: any = null;
            if (data.grant_type === 'authorization_code') {
                const verifier = required(data.code_verifier, 128);
                if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) throw new PlanningError(400, 'Verificador PKCE inválido.', 'invalid_grant');
                result = await store.exchangeCode(client.id, required(data.code, 512), verifier, required(data.redirect_uri));
            } else if (data.grant_type === 'refresh_token') {
                // Accept the original scopes; changing permissions requires fresh consent.
                const requested = data.scope === undefined ? undefined : required(data.scope, 200).split(' ').filter(Boolean);
                result = await store.refresh(client.id, required(data.refresh_token, 512), requested);
            } else throw new PlanningError(400, 'Tipo de concessão não suportado.', 'unsupported_grant_type');
            if (!result) throw new PlanningError(400, 'Código ou token inválido, expirado ou já utilizado.', 'invalid_grant');
            return json(res, 200, result);
        } catch (error) { fail(res, error); }
    };
}
