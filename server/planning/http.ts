import type { IncomingMessage, ServerResponse } from 'node:http';
import { PlanningError, assertOrigin, authenticateUser } from './security.js';
import type { PlanningConfig } from './security.js';
import type { PlanningStore } from './store.js';
import { PlanningService, idSchema } from './service.js';
import { z } from 'zod';

export type Request = IncomingMessage & { body?: any };
export function json(res: ServerResponse, status: number, body: unknown) {
    res.statusCode = status; res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.end(JSON.stringify(body));
}
export async function body(req: Request, form = false) {
    const contentType = (req.headers['content-type'] || '').split(';')[0].toLowerCase();
    if (form ? contentType !== 'application/x-www-form-urlencoded' : contentType !== 'application/json')
        throw new PlanningError(415, 'Formato de pedido não suportado.');
    let raw = req.body;
    if (raw === undefined) {
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of req) { const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += b.length;
            if (size > 262144) throw new PlanningError(413, 'Pedido muito grande.'); chunks.push(b); }
        raw = Buffer.concat(chunks).toString('utf8');
    }
    if (typeof raw === 'object' && !Buffer.isBuffer(raw)) {
        if (Buffer.byteLength(JSON.stringify(raw)) > 262144) throw new PlanningError(413, 'Pedido muito grande.');
        return raw;
    }
    raw = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (Buffer.byteLength(raw) > 262144) throw new PlanningError(413, 'Pedido muito grande.');
    if (form) {
        const entries = new URLSearchParams(raw); const result: Record<string, string> = {};
        for (const [key, value] of entries) { if (Object.hasOwn(result, key)) throw new PlanningError(400, 'Parâmetro repetido.'); result[key] = value; }
        return result;
    }
    try { return JSON.parse(raw); } catch { throw new PlanningError(400, 'JSON inválido.'); }
}
export function publicError(error: any) {
    if (error instanceof PlanningError) return error;
    if (error instanceof z.ZodError) return new PlanningError(400, 'Confira os campos obrigatórios e seus formatos.');
    if (['23505', '23503', '55P03', '40001', '40P01'].includes(error?.code)) return new PlanningError(409, 'Os dados ou a agenda mudaram. Atualize a proposta e tente novamente.');
    if (error?.code === 'P0001') return new PlanningError(409, String(error.message).slice(0, 500));
    if (error instanceof Error && !(error as any).code && /^(Confira|Defina|Selecione|Consulte|Revise|Informe|Use |Há |O curso |A soma |A proposta |A agenda |A consulta |Rotina recebida |Calendário incompleto|Intervalos protegidos)/.test(error.message))
        return new PlanningError(400, error.message.slice(0, 500));
    return new PlanningError(503, 'O planejamento não pôde ser concluído. Atualize a consulta antes de tentar novamente.');
}
export function fail(res: ServerResponse, error: unknown) {
    const safe = publicError(error);
    if (safe.status >= 500) console.error('[planning] operação indisponível', { status: safe.status });
    json(res, safe.status, { error: safe.code, message: safe.message });
}
const appRequestSchema = z.discriminatedUnion('action', [
    z.object({ action: z.literal('authorization'), id: idSchema }).strict(),
    z.object({ action: z.literal('decideAuthorization'), id: idSchema, version: z.string().regex(/^[a-f0-9]{64}$/), approve: z.boolean() }).strict(),
    z.object({ action: z.literal('proposal'), id: idSchema }).strict(),
    z.object({ action: z.literal('confirmProposal'), id: idSchema, version: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
    z.object({ action: z.literal('connections') }).strict(),
    z.object({ action: z.literal('revokeConnection'), id: idSchema }).strict()
]);
export function appHandler(config: PlanningConfig | null, store: PlanningStore | null, fetcher = fetch) {
    return async (req: Request, res: ServerResponse) => {
        if (!config || !store) return json(res, 404, { message: 'Integração não habilitada.' });
        try {
            if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); return json(res, 405, { message: 'Use POST.' }); }
            // Only the authenticated EduPlanner page may approve grants or proposals.
            if (req.headers.origin !== config.origin) throw new PlanningError(403, 'Confirme a proposta na página do EduPlanner.', 'access_denied');
            assertOrigin(req.headers.origin, config, true);
            const request = appRequestSchema.parse(await body(req));
            const actor = await authenticateUser(req.headers.authorization, config, fetcher);
            let result: any;
            switch (request.action) {
                case 'authorization': result = await store.authorization(request.id, actor); break;
                case 'decideAuthorization': result = await store.decideAuthorization(request.id, actor, request.version, request.approve); break;
                case 'proposal': result = await store.proposal(actor, request.id); break;
                case 'confirmProposal': result = await new PlanningService(store).confirm(actor, request.id, request.version); break;
                case 'connections': result = await store.connections(actor); break;
                case 'revokeConnection': result = await store.revokeConnection(actor, request.id); break;
            }
            return json(res, 200, result);
        } catch (error) { fail(res, error); }
    };
}
