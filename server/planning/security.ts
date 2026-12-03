import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto';
export const scopes = ['planning:read', 'planning:propose'] as const;
export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const opaqueToken = () => randomBytes(32).toString('base64url');
export const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export const pkce = (value: string) => createHash('sha256').update(value).digest('base64url');
export function equal(a: string, b: string) {
    const left = Buffer.from(a), right = Buffer.from(b);
    return left.length === right.length && timingSafeEqual(left, right);
}
export class PlanningError extends Error {
    constructor(public status: number, message: string, public code = 'invalid_request') { super(message); }
}
export interface PlanningConfig {
    origin: string; resource: string; supabaseUrl: string; publishableKey: string;
    connection: string; databaseCa?: string; enabled: boolean; allowedOrigins: string[];
}
export function configuration(env: Record<string, string | undefined>): PlanningConfig | null {
    if (env.EDUPLANNER_MCP_ENABLED !== 'true') return null;
    try {
        const origin = new URL(env.EDUPLANNER_MCP_ORIGIN || '');
        const db = new URL(env.EDUPLANNER_MCP_DB_URL || '');
        const auth = new URL(env.VITE_SUPABASE_URL || env.EDUPLANNER_AUTH_URL || '');
        if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
            || auth.protocol !== 'https:' || auth.username || auth.password || auth.pathname !== '/' || auth.search || auth.hash
            || !['postgres:', 'postgresql:'].includes(db.protocol) || !db.password || !db.hostname || db.pathname.length < 2 || db.search || db.hash
            || !/^eduplanner_planning_login(?:\.[a-z0-9]+)?$/.test(decodeURIComponent(db.username))) return null;
        const publishableKey = env.VITE_SUPABASE_ANON_KEY || env.EDUPLANNER_AUTH_PUBLISHABLE_KEY || '';
        if (!publishableKey || publishableKey.startsWith('sb_secret_')) return null;
        if (!publishableKey.startsWith('sb_publishable_')) {
            const payload = JSON.parse(Buffer.from(publishableKey.split('.')[1], 'base64url').toString());
            if (payload.role !== 'anon') return null;
        }
        const databaseCa = env.EDUPLANNER_MCP_DB_CA?.trim();
        if (databaseCa && !new X509Certificate(databaseCa).ca) return null;
        return { origin: origin.origin, resource: `${origin.origin}/api/planejamento-mcp`, supabaseUrl: auth.origin,
            publishableKey, connection: env.EDUPLANNER_MCP_DB_URL!, enabled: true,
            ...(databaseCa ? { databaseCa } : {}),
            allowedOrigins: [origin.origin, 'https://chatgpt.com', 'https://claude.ai'] };
    } catch { return null; }
}
export function assertOrigin(origin: string | undefined, config: PlanningConfig, required = false) {
    if ((!origin && required) || (origin && !config.allowedOrigins.includes(origin)))
        throw new PlanningError(403, 'Origem não autorizada.', 'access_denied');
}
export async function authenticateUser(header: string | undefined, config: PlanningConfig, fetcher = fetch): Promise<string> {
    const token = /^Bearer ([^\s]+)$/i.exec(header || '')?.[1];
    if (!token || token.length > 8192) throw new PlanningError(401, 'Entre no EduPlanner para continuar.', 'invalid_token');
    let response: Response;
    try { response = await fetcher(`${config.supabaseUrl}/auth/v1/user`, { headers: {
        apikey: config.publishableKey, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(6000), redirect: 'error' }); }
    catch { throw new PlanningError(503, 'Não foi possível conferir seu login. Tente novamente.'); }
    if (!response.ok) throw new PlanningError(401, 'Entre novamente no EduPlanner.', 'invalid_token');
    const user = await response.json();
    if (!uuidPattern.test(user?.id) || user?.is_anonymous === true) throw new PlanningError(401, 'Login inválido.', 'invalid_token');
    return user.id;
}
export function saoPauloNow(date = new Date()): Date {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit',
        day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(date);
    const p = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return new Date(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
}
