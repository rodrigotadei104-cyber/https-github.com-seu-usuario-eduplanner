import { createHash, timingSafeEqual } from 'node:crypto';

export const zone = 'America/Sao_Paulo';
export const alfredAccount = 'eduplanner_alfred_login';
// The identity/isolation proof is connection-scoped: re-run on a new connection and at least every ttlMs,
// instead of scanning pg_proc on every request. The availability statement itself stays a fixed read-only SELECT,
// so a privilege drift inside the TTL window cannot turn it into a write.
export function identityGuard({ ttlMs = 60000, now = () => Date.now() } = {}) {
    let checkedAt = 0;
    return async tx => {
        if (checkedAt && now() - checkedAt < ttlMs) return;
        const [identity] = await tx`
            select current_user::text as name, r.rolsuper or r.rolbypassrls as privileged,
                   pg_has_role(current_user, 'eduplanner_alfred_read', 'USAGE') as allowed,
                   not exists (
                       select from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
                       where n.nspname='public' and (p.prosecdef or p.provolatile='v')
                         and has_function_privilege(current_user,p.oid,'EXECUTE')
                   ) as routine_isolation
            from pg_catalog.pg_roles r where r.rolname=current_user`;
        if (identity?.name !== alfredAccount || identity?.privileged !== false || identity?.allowed !== true || identity?.routine_isolation !== true) throw new Error('Identidade indevida');
        checkedAt = now();
    };
}
const dayFormat = new Intl.DateTimeFormat('en-CA', {timeZone: zone, year:'numeric',month:'2-digit',day:'2-digit'});
const dateKey = /^\d{4}-\d\d-\d\d$/;
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?$/;
const inputs = new Set(['instrutor','inicio','fim','sala','diaSemana']);
const defaults = [{inicio:'08:00',fim:'12:00'}, {inicio:'13:00',fim:'17:00'}];
const digest = str => createHash('sha256').update(str).digest();
const text = (v,min,max) => typeof v==='string' && v.trim().length>=min && v.trim().length<=max && !/[\p{Cc}\p{Cf}]/u.test(v) ? v.trim():null;
const validDate = x => typeof x==='string' && dateKey.test(x) && Number.isFinite(Date.parse(x)) && new Date(x).toISOString().slice(0,10)===x;
const days = (start,end) => Array.from({length:1+(Date.parse(end)-Date.parse(start))/86400000},(_,i)=>new Date(Date.parse(start)+i*86400000).toISOString().slice(0,10));
const seconds = t => {
    if(typeof t!=='string'||!clock.test(t)) return NaN;
    const [h,m,s=0]=t.split(':').map(Number); return h*3600+m*60+s;
};
function overlaps(b,window) {
    const start=seconds(b.inicio),end=seconds(b.fim);
    return !Number.isFinite(start)||!Number.isFinite(end)||end<=start||
        (start<seconds(window.fim)&&end>seconds(window.inicio));
}
function getInput(query,now) {
    if (!query || Object.keys(query).some(k=>!inputs.has(k))) return null;
    const {inicio,fim}=query;
    const instrutor=text(query.instrutor,3,100);
    const sala=query.sala===undefined?null:text(query.sala,1,100);
    if(!instrutor || (query.sala!==undefined&&!sala) || !validDate(inicio) || !validDate(fim) ||
       inicio<dayFormat.format(now) || fim<inicio || Date.parse(fim)-Date.parse(inicio)>30*86400000) return null;
    const d=query.diaSemana;
    if (d!==undefined && (typeof d!=='string'||! /^[0-6]$/.test(d))) return null;
    return {instrutor,inicio,fim,sala,diaSemana:d===undefined?null:Number(d)};
}

// Availability logic follows the existing scheduler: holidays, blocked dates, full-day
// absences, invalid hours, protected breaks, and legacy bookings never imply availability.
export function summarize(input, rows, now) {
    const today=dayFormat.format(now);
    const localTime=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(now);
    return days(input.inicio,input.fim).filter(d=>input.diaSemana===null||new Date(d).getUTCDay()===input.diaSemana).map(data=>{
        const dayRows=rows.filter(row=>row.data===data);
        const blocked=dayRows.filter(row=>row.integral===true);
        const turnos=defaults.map(w=>{
            const iniciado=data===today&&seconds(w.inicio)<=seconds(localTime);
            const causas=[...new Set(dayRows.filter(b=>b.integral===true||overlaps(b,w)).map(b=>b.tipo))];
            return {...w,status:blocked.length||causas.length?'ocupado':iniciado?'turno_iniciado':'sem_conflito',causas};
        });
        return {data,turnos};
    });
}
export function availabilityHandler({store,token,now=()=>new Date()}) {
    return async function handler(req,res) {
        res.setHeader('Cache-Control','private, no-store, max-age=0');
        res.setHeader('X-Content-Type-Options','nosniff');
        if(req.method!=='GET'){res.setHeader('Allow','GET');return res.status(405).json({erro:'Método não permitido.'});}
        if(typeof token!=='string'||! /^[a-f0-9]{64}$/i.test(token)||!store) return res.status(503).json({erro:'Consulta indisponível.'});
        const header=req.headers?.authorization;
        if(typeof header!=='string'||! /^Bearer [a-f0-9]{64}$/i.test(header)||!timingSafeEqual(digest(header.slice(7)),digest(token)))
            return res.status(401).json({erro:'Acesso não autorizado.'});
        const time=now(),input=getInput(req.query,time);
        if(!input) return res.status(400).json({erro:'Informe instrutor e datas válidas (até 31 dias; diaSemana opcional de 0 a 6).'});
        try {
            const result=await store(input);
            if(result?.kind==='not_found') return res.status(404).json({erro:'Instrutor ativo não encontrado na unidade.'});
            if(result?.kind==='ambiguous') return res.status(409).json({erro:'Mais de um resultado. Informe o nome completo.'});
            if(result?.kind==='unknown_room') return res.status(404).json({erro:'Sala não reconhecida pelos registros. Confira o nome no Mapa de Salas.'});
            if(result?.kind!=='ok'||!Array.isArray(result.rows)||result.rows.some(r=>!validDate(r?.data)||!['aula','evento','ferias','sala','feriado','bloqueio','pausa'].includes(r.tipo)))
                throw new Error('Dados de agenda inválidos');
            const turnos=summarize(input,result.rows,time);
            return res.status(200).json({unidade:'Araraquara - SP',instrutor:result.instrutor,sala:input.sala,
                fuso:zone,consultadoEm:time.toISOString(),
                criterio:'Sem conflito cadastrado nos turnos informados; não confirma jornada, reserva ou disponibilidade fora do EduPlanner.', dias:turnos});
        } catch {
            return res.status(503).json({erro:'Não foi possível confirmar a agenda. Tente novamente.'});
        }
    };
}
