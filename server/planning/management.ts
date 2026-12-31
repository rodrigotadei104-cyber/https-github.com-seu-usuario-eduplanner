import { z } from 'zod';
import { PlanningError, saoPauloNow } from './security.js';
import type { Actor, PlanningStore } from './store.js';
import { idSchema, windowSchema } from './service.js';
import { parseInstructorPlanningData } from '../../utils/instructorPlanningData.js';
import { computeInstructorTurns, protectedWorkBreaks, suggestedWorkPeriods } from '../../utils/instructorTurns.js';
import { planningMinutes, validateRoutine } from '../../utils/instructorPlanning.js';
import type { PlanningBooking, PlanningBlock, RoutineWindow } from '../../utils/instructorPlanning.js';
import { localDateKey } from '../../utils/turmaChanges.js';
import { shiftDateKey, validDateKey } from '../../utils/turmaReschedule.js';
import { resolvePeriod, monthPeriod, weekStartKey, weeksInPeriod, groupFeriasPeriods, roomFreeIntervals, roundHours, occupancyPercent } from '../../utils/managementReports.js';
import type { FeriasRow } from '../../utils/managementReports.js';

const daySchema = z.string().refine(validDateKey, 'Informe uma data válida no formato AAAA-MM-DD.');
const periodFields = { de: daySchema.optional(), ate: daySchema.optional() };
export const disponibilidadeInstrutorSchema = z.object({ instrutorId: idSchema, ...periodFields }).strict();
export const agendaInstrutorSchema = z.object({ instrutorId: idSchema, ...periodFields }).strict();
export const listarTurmasSchema = z.object({
    busca: z.string().trim().max(100).default(''),
    status: z.enum(['planejada', 'em_andamento', 'concluida', 'cancelada']).optional(),
    cursoId: idSchema.optional(), instrutorId: idSchema.optional(),
    pagina: z.number().int().min(0).max(1000).default(0)
}).strict();
export const disponibilidadeSalaSchema = z.object({ sala: z.string().trim().min(1).max(160).optional(), ...periodFields, janelas: z.array(windowSchema).max(28).optional() }).strict();
export const feriasInstrutoresSchema = z.object({ instrutorId: idSchema.optional(), ...periodFields }).strict();
export const cargaHorariaSchema = z.object({ instrutorId: idSchema.optional(), ...periodFields }).strict();
export const conflitosSchema = z.object({ ...periodFields, instrutorId: idSchema.optional(), sala: z.string().trim().min(1).max(160).optional() }).strict();
export const ocupacaoSemanalSchema = z.object({ ...periodFields, instrutorId: idSchema.optional() }).strict();
export const indicadoresSchema = z.object({ ...periodFields }).strict();
export const habilitacoesSchema = z.object({ instrutorId: idSchema.optional() }).strict();

export class ManagementService {
    constructor(readonly store: PlanningStore, private clock = () => new Date()) {}
    private today(): string { return localDateKey(saoPauloNow(this.clock())); }
    private monthOrDefault(raw: { de?: string; ate?: string }, today: string) {
        const month = monthPeriod(today);
        return resolvePeriod({ de: raw.de ?? month.de, ate: raw.ate ?? (raw.de ? undefined : month.ate) }, today, { maxDays: 366, defaultDays: 31, pastDays: 366 });
    }
    private async instructor(tx: any, actor: Actor, id: string) {
        const [person] = await tx`select id,nome from public.instrutores where id=${id}::uuid and tenant_id=${actor.tenantId}::uuid and active is not false`;
        if (!person) throw new PlanningError(404, 'Instrutor indisponível nesta unidade.');
        return person;
    }
    private async calendar(tx: any, actor: Actor, de: string, ate: string) {
        const feriados = await tx`select data::text data,descricao from public.feriados where tenant_id=${actor.tenantId}::uuid and ativo is true and data between ${de}::date and ${ate}::date order by data`;
        const bloqueios = await tx`select data::text data,motivo descricao from public.datas_bloqueadas where tenant_id=${actor.tenantId}::uuid and ativo is true and data between ${de}::date and ${ate}::date order by data`;
        return { feriados, bloqueios };
    }
    private measures(tx: any) {
        return tx`count(*)::int aulas,
            sum(extract(epoch from (a.horario_fim-a.horario_inicio))/60)::int minutos,
            sum(coalesce(a.carga_horaria_materia,round(extract(epoch from (a.horario_fim-a.horario_inicio))/60/coalesce(nullif(cc.tipo_hora_min,'')::numeric,c.minutos_por_hora::numeric,60),6))) "horasAula"`;
    }
    // Legacy lessons without instrutor_id are attributed by exact trimmed name, as the planning RPCs do.
    private cargaBase(tx: any, actor: Actor, de: string, ate: string, instrutorId?: string) {
        return tx`from public.aulas a
            left join lateral (
                select i.id,i.nome from public.instrutores i
                where i.tenant_id=${actor.tenantId}::uuid
                and (i.id=a.instrutor_id or (a.instrutor_id is null and a.nome_instrutor is not null and lower(btrim(i.nome))=lower(btrim(a.nome_instrutor))))
                order by i.id limit 1
            ) i on true
            left join public.disciplinas_curso d on d.id=a.disciplina_id
            left join public.catalogo_cursos cc on cc.id=d.curso_id
            left join public.cursos c on c.id=a.curso_id
            where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date
            and a.status::text is distinct from 'cancelada'
            and (${instrutorId ?? null}::uuid is null or i.id=${instrutorId ?? null}::uuid)`;
    }
    private cargaRanking(tx: any, actor: Actor, de: string, ate: string, instrutorId: string | undefined, limit: number) {
        return tx`select i.id "instrutorId",i.nome instrutor,${this.measures(tx)},
            count(*) filter (where a.status::text='concluida')::int concluidas,
            count(*) filter (where a.status::text='agendada')::int agendadas
            ${this.cargaBase(tx, actor, de, ate, instrutorId)}
            group by i.id,i.nome order by minutos desc nulls last,i.nome nulls last,i.id nulls last limit ${limit}`;
    }
    async disponibilidadeInstrutor(actorId: string, raw: unknown) {
        const args = disponibilidadeInstrutorSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = resolvePeriod(args, this.today(), { maxDays: 180, defaultDays: 7, futureOnly: true });
            const person = await this.instructor(tx, actor, args.instrutorId);
            const [{ result: base }] = await tx`select public.consultar_planejamento_instrutor(${args.instrutorId}::uuid,${de}::date,${ate}::date) result`;
            const planning = parseInstructorPlanningData(base);
            const reference = suggestedWorkPeriods(planning.routine.janelas, planning.history, planning.historyFrom, planning.historyTo);
            const days = computeInstructorTurns({ from: de, to: ate, windows: reference.windows,
                pauses: protectedWorkBreaks(planning.routine.janelas, planning.routine.pausas),
                bookings: planning.bookings, blocks: planning.blocks, simulated: [], now: saoPauloNow(this.clock()) });
            let minutosLivres = 0, minutosOcupados = 0;
            const dias = days.map(day => {
                for (const turn of day.turnos) {
                    const minutes = planningMinutes(turn.fim) - planningMinutes(turn.inicio);
                    if (turn.status === 'disponivel') minutosLivres += minutes; else minutosOcupados += minutes;
                }
                return { data: day.data, bloqueios: day.bloqueios, turnos: day.turnos.map(t => ({ inicio: t.inicio, fim: t.fim, status: t.status, motivo: t.motivo })) };
            });
            return { instrutor: person, periodo: { de, ate }, origemJanelas: reference.source, dias, resumo: { minutosLivres, minutosOcupados } };
        });
    }
    async agendaInstrutor(actorId: string, raw: unknown) {
        const args = agendaInstrutorSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = resolvePeriod(args, this.today(), { maxDays: 180, defaultDays: 7, pastDays: 366 });
            const person = await this.instructor(tx, actor, args.instrutorId);
            const lessons = await tx`select a.id,a.data::text data,a.horario_inicio inicio,a.horario_fim fim,a.status::text status,a.sala,
                a.numero_turma "numeroTurma",a.turma_id "turmaId",a.instrutor_id is null "legado",
                coalesce(cc.nome_curso,c.nome,a.nome_curso) curso,coalesce(d.nome_disciplina,a.nome_materia) disciplina
                from public.aulas a
                left join public.disciplinas_curso d on d.id=a.disciplina_id
                left join public.catalogo_cursos cc on cc.id=d.curso_id
                left join public.cursos c on c.id=a.curso_id
                where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date and a.status::text is distinct from 'cancelada'
                and (a.instrutor_id=${args.instrutorId}::uuid or (a.instrutor_id is null and lower(btrim(a.nome_instrutor))=lower(btrim(${person.nome}))))
                order by a.data,a.horario_inicio,a.id limit 2001`;
            const events = await tx`select e.id,e.date::text data,e.start_time inicio,e.end_time fim,e.name nome,e.type tipo,e.status::text status,e.room sala
                from public.events e where e.tenant_id=${actor.tenantId}::uuid and e.instructor_id=${args.instrutorId}::uuid
                and e.date between ${de}::date and ${ate}::date and e.status is distinct from 'cancelado'
                order by e.date,e.start_time,e.id limit 2001`;
            const calendar = await this.calendar(tx, actor, de, ate);
            const aulas = lessons.slice(0, 2000);
            return { instrutor: person, periodo: { de, ate }, aulas, eventos: events.slice(0, 2000),
                truncado: lessons.length > 2000 || events.length > 2000, ...calendar,
                resumo: { totalAulas: aulas.length, minutosAulas: aulas.reduce((sum: number, a: any) => sum + Math.max(0, planningMinutes(a.fim) - planningMinutes(a.inicio)), 0) } };
        });
    }
    async listarTurmas(actorId: string, raw: unknown) {
        const args = listarTurmasSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const rows = await tx`select t.id,t.numero_turma numero,t.status::text status,t.data_inicio::text "dataInicio",t.sala_padrao sala,
                t.curso_id "cursoId",cc.nome_curso curso,t.instrutor_id "instrutorId",i.nome instrutor,
                ag.total "totalAulas",ag.primeira "primeiraAula",ag.ultima "ultimaAula",ag.pessoas "instrutoresDistintos",ag.sem_instrutor "aulasSemInstrutor"
                from public.turmas t
                left join public.catalogo_cursos cc on cc.id=t.curso_id
                left join public.instrutores i on i.id=t.instrutor_id
                left join lateral (
                    select count(*)::int total,min(a.data)::text primeira,max(a.data)::text ultima,
                    count(distinct a.instrutor_id)::int pessoas,
                    count(*) filter (where a.instrutor_id is null and a.status::text is distinct from 'cancelada')::int sem_instrutor
                    from public.aulas a where a.turma_id=t.id and a.tenant_id=t.tenant_id
                ) ag on true
                where t.tenant_id=${actor.tenantId}::uuid
                and (${args.busca}='' or t.numero_turma ilike ${`%${args.busca}%`} or cc.nome_curso ilike ${`%${args.busca}%`})
                and (${args.status ?? null}::text is null or t.status::text=${args.status ?? null})
                and (${args.cursoId ?? null}::uuid is null or t.curso_id=${args.cursoId ?? null}::uuid)
                and (${args.instrutorId ?? null}::uuid is null or t.instrutor_id=${args.instrutorId ?? null}::uuid)
                order by t.data_inicio desc nulls last,t.numero_turma,t.id limit 26 offset ${args.pagina * 25}`;
            return { turmas: rows.slice(0, 25), proximaPagina: rows.length > 25 ? args.pagina + 1 : null };
        });
    }
    async disponibilidadeSala(actorId: string, raw: unknown) {
        const args = disponibilidadeSalaSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = resolvePeriod(args, this.today(), { maxDays: 180, defaultDays: 7, pastDays: 366 });
            if (!args.sala) {
                const rows = await tx`select min(s.nome) nome,sum(s.n)::int "ocupacoesNoPeriodo" from (
                    select lower(btrim(a.sala)) chave,min(a.sala) nome,count(*)::int n
                    from public.aulas a where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date
                    and a.status::text is distinct from 'cancelada' and nullif(btrim(a.sala),'') is not null group by lower(btrim(a.sala))
                    union all
                    select lower(btrim(e.room)),min(e.room),count(*)::int
                    from public.events e where e.tenant_id=${actor.tenantId}::uuid and e.date between ${de}::date and ${ate}::date
                    and e.status is distinct from 'cancelado' and nullif(btrim(e.room),'') is not null group by lower(btrim(e.room))
                    union all
                    select lower(btrim(t.sala_padrao)),min(t.sala_padrao),0
                    from public.turmas t where t.tenant_id=${actor.tenantId}::uuid and nullif(btrim(t.sala_padrao),'') is not null group by lower(btrim(t.sala_padrao))
                ) s group by s.chave order by nome limit 201`;
                return { periodo: { de, ate }, salas: rows.slice(0, 200), truncado: rows.length > 200 };
            }
            const bookings = await tx`select x.data,x.inicio,x.fim,x.descricao,x.tipo from (
                select a.data::text data,a.horario_inicio inicio,a.horario_fim fim,coalesce(nullif(a.numero_turma,''),a.nome_materia,a.nome_curso,'Aula') descricao,'aula' tipo,a.id::text id
                from public.aulas a where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date
                and a.status::text is distinct from 'cancelada' and lower(btrim(a.sala))=lower(btrim(${args.sala}))
                union all
                select e.date::text,e.start_time,e.end_time,e.name,'evento',e.id::text
                from public.events e where e.tenant_id=${actor.tenantId}::uuid and e.date between ${de}::date and ${ate}::date
                and e.status is distinct from 'cancelado' and lower(btrim(e.room))=lower(btrim(${args.sala}))
            ) x order by x.data,x.inicio,x.id limit 2001`;
            const calendar = await this.calendar(tx, actor, de, ate);
            const ocupacoes = bookings.slice(0, 2000);
            let livres: Array<{ data: string; intervalos: Array<{ inicio: string; fim: string }> }> | undefined;
            if (args.janelas) {
                const invalid = validateRoutine(args.janelas);
                if (invalid) throw new PlanningError(400, invalid);
                const blocked = new Set([...calendar.feriados, ...calendar.bloqueios].map((b: any) => b.data));
                const byDay = new Map<string, any[]>();
                for (const item of ocupacoes) byDay.set(item.data, [...(byDay.get(item.data) || []), item]);
                livres = [];
                for (let data = de; data <= ate; data = shiftDateKey(data, 1)) {
                    const weekday = new Date(`${data}T12:00:00`).getDay();
                    const windows = args.janelas.filter(w => w.dia === weekday);
                    if (!windows.length) continue;
                    const intervalos = roomFreeIntervals(windows, byDay.get(data) || [], blocked.has(data));
                    if (intervalos.length) livres.push({ data, intervalos });
                }
            }
            return { sala: args.sala, periodo: { de, ate }, ocupacoes, truncado: bookings.length > 2000, ...calendar, livres };
        });
    }
    async feriasInstrutores(actorId: string, raw: unknown) {
        const args = feriasInstrutoresSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = resolvePeriod(args, this.today(), { maxDays: 366, defaultDays: 30, pastDays: 366 });
            const rows = await tx`select e.instructor_id "instrutorId",i.nome instrutor,e.date::text data,e.name nome
                from public.events e join public.instrutores i on i.id=e.instructor_id
                where e.tenant_id=${actor.tenantId}::uuid and e.type='ferias' and e.status is distinct from 'cancelado'
                and e.date between ${de}::date and ${ate}::date
                and (${args.instrutorId ?? null}::uuid is null or e.instructor_id=${args.instrutorId ?? null}::uuid)
                order by i.nome,e.date,e.id limit 2001`;
            return { periodo: { de, ate }, ferias: groupFeriasPeriods(rows.slice(0, 2000) as FeriasRow[]), truncado: rows.length > 2000 };
        });
    }
    async cargaHoraria(actorId: string, raw: unknown) {
        const args = cargaHorariaSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = this.monthOrDefault(args, this.today());
            const rows = await this.cargaRanking(tx, actor, de, ate, args.instrutorId, 201);
            const instrutores = rows.slice(0, 200).map((r: any) => ({ ...r, instrutor: r.instrutor ?? 'Sem instrutor vinculado',
                minutos: Number(r.minutos ?? 0), horasAula: roundHours(Number(r.horasAula ?? 0)) }));
            const [totals] = await tx`select ${this.measures(tx)} ${this.cargaBase(tx, actor, de, ate, args.instrutorId)}`;
            let detalhe: any[] | undefined;
            if (args.instrutorId) {
                const detail = await tx`select coalesce(d.nome_disciplina,a.nome_materia,'Sem disciplina') disciplina,d.id "disciplinaId",${this.measures(tx)}
                    ${this.cargaBase(tx, actor, de, ate, args.instrutorId)}
                    group by d.id,coalesce(d.nome_disciplina,a.nome_materia,'Sem disciplina')
                    order by minutos desc nulls last,disciplina limit 100`;
                detalhe = detail.map((r: any) => ({ ...r, minutos: Number(r.minutos ?? 0), horasAula: roundHours(Number(r.horasAula ?? 0)) }));
            }
            return { periodo: { de, ate }, instrutores, truncado: rows.length > 200, detalhe,
                total: { aulas: totals.aulas, minutos: Number(totals.minutos ?? 0), horasAula: roundHours(Number(totals.horasAula ?? 0)) } };
        });
    }
    async conflitos(actorId: string, raw: unknown) {
        const args = conflitosSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = resolvePeriod(args, this.today(), { maxDays: 92, defaultDays: 30, pastDays: 366 });
            const janela = tx`with janela as (
                select a.id,a.data,a.horario_inicio inicio,a.horario_fim fim,a.sala,a.turma_id,
                coalesce(nullif(a.numero_turma,''),a.nome_materia,a.nome_curso,'Aula') descricao,
                coalesce(a.instrutor_id,(select i.id from public.instrutores i where i.tenant_id=a.tenant_id and a.nome_instrutor is not null
                    and lower(btrim(i.nome))=lower(btrim(a.nome_instrutor)) order by i.id limit 1)) instrutor_chave
                from public.aulas a
                where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date and a.status::text is distinct from 'cancelada'
            )`;
            const filtro = tx`(${args.instrutorId ?? null}::uuid is null or a.instrutor_chave=${args.instrutorId ?? null}::uuid)
                and (${args.sala ?? null}::text is null or lower(btrim(a.sala))=lower(btrim(${args.sala ?? null})))`;
            const nome = tx`(select i.nome from public.instrutores i where i.id=a.instrutor_chave)`;
            const queries = [
                tx`${janela} select 'instrutor_sobreposto' tipo,a.data::text data,a.inicio,a.fim,${nome} instrutor,a.sala,array[a.id,b.id] "aulaIds",
                    'Aulas sobrepostas do mesmo instrutor: '||a.descricao||' e '||b.descricao descricao
                    from janela a join janela b on a.data=b.data and a.id<b.id and a.instrutor_chave is not null and a.instrutor_chave=b.instrutor_chave and a.inicio<b.fim and a.fim>b.inicio
                    where ${filtro}
                    union all
                    select 'instrutor_sobreposto',a.data::text,a.inicio,a.fim,${nome},a.sala,array[a.id,e.id],
                    'Aula e evento sobrepostos do instrutor: '||a.descricao||' e '||e.name
                    from janela a join public.events e on e.tenant_id=${actor.tenantId}::uuid and e.date=a.data and e.instructor_id=a.instrutor_chave
                    and e.type is distinct from 'ferias' and e.status is distinct from 'cancelado' and e.start_time<a.fim and e.end_time>a.inicio
                    where ${filtro}
                    order by data,inicio limit 501`,
                tx`${janela} select 'sala_sobreposta' tipo,a.data::text data,a.inicio,a.fim,null instrutor,a.sala,array[a.id,b.id] "aulaIds",
                    'Sala ocupada por duas aulas: '||a.descricao||' e '||b.descricao descricao
                    from janela a join janela b on a.data=b.data and a.id<b.id and nullif(btrim(a.sala),'') is not null
                    and lower(btrim(a.sala))=lower(btrim(b.sala)) and a.inicio<b.fim and a.fim>b.inicio
                    where ${filtro}
                    union all
                    select 'sala_sobreposta',a.data::text,a.inicio,a.fim,null,a.sala,array[a.id,e.id],
                    'Sala ocupada por aula e evento: '||a.descricao||' e '||e.name
                    from janela a join public.events e on e.tenant_id=${actor.tenantId}::uuid and e.date=a.data and nullif(btrim(e.room),'') is not null
                    and lower(btrim(e.room))=lower(btrim(a.sala)) and e.status is distinct from 'cancelado' and e.start_time<a.fim and e.end_time>a.inicio
                    where ${filtro}
                    order by data,inicio limit 501`,
                tx`${janela} select 'aula_em_ferias' tipo,a.data::text data,a.inicio,a.fim,${nome} instrutor,a.sala,array[a.id,e.id] "aulaIds",
                    'Aula durante férias do instrutor' descricao
                    from janela a join public.events e on e.tenant_id=${actor.tenantId}::uuid and e.date=a.data and e.type='ferias'
                    and e.status is distinct from 'cancelado' and e.instructor_id=a.instrutor_chave
                    where a.instrutor_chave is not null and ${filtro}
                    order by a.data,a.inicio limit 501`,
                tx`${janela} select 'feriado_bloqueio' tipo,a.data::text data,a.inicio,a.fim,null instrutor,a.sala,array[a.id] "aulaIds",
                    'Feriado: '||coalesce(f.descricao,'') descricao
                    from janela a join public.feriados f on f.tenant_id=${actor.tenantId}::uuid and f.data=a.data and f.ativo is true
                    where ${filtro}
                    union all
                    select 'feriado_bloqueio',a.data::text,a.inicio,a.fim,null,a.sala,array[a.id],
                    'Bloqueio: '||coalesce(b.motivo,'')
                    from janela a join public.datas_bloqueadas b on b.tenant_id=${actor.tenantId}::uuid and b.data=a.data and b.ativo is true
                    where ${filtro}
                    order by data,inicio limit 501`,
                tx`${janela} select 'sem_instrutor' tipo,a.data::text data,a.inicio,a.fim,null instrutor,a.sala,array[a.id] "aulaIds",
                    'Aula sem instrutor vinculado: '||a.descricao descricao
                    from janela a where a.instrutor_chave is null and ${filtro}
                    order by a.data,a.inicio limit 501`
            ];
            if (!args.instrutorId) queries.push(tx`${janela} select 'turma_sem_instrutor' tipo,
                (select min(a.data) from janela a where a.turma_id=t.id)::text data,null::time inicio,null::time fim,null instrutor,t.sala_padrao sala,
                array[]::uuid[] "aulaIds",'Turma '||t.numero_turma||' sem instrutor de referência' descricao
                from public.turmas t where t.tenant_id=${actor.tenantId}::uuid and t.instrutor_id is null and t.status::text in ('planejada','em_andamento')
                and (${args.sala ?? null}::text is null or lower(btrim(t.sala_padrao))=lower(btrim(${args.sala ?? null})))
                and exists(select 1 from janela a where a.turma_id=t.id)
                order by data nulls last,t.numero_turma limit 501`);
            const rows: any[] = [];
            for (const query of queries) rows.push(...await query);
            rows.sort((a, b) => String(a.data).localeCompare(String(b.data)) || String(a.inicio ?? '').localeCompare(String(b.inicio ?? '')) || a.tipo.localeCompare(b.tipo));
            return { periodo: { de, ate }, conflitos: rows.slice(0, 500), total: rows.length, truncado: rows.length > 500 };
        });
    }
    async ocupacaoSemanal(actorId: string, raw: unknown) {
        const args = ocupacaoSemanalSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const { de, ate } = resolvePeriod(args, this.today(), { maxDays: 92, defaultDays: 28, futureOnly: true });
            const people = await tx`select id,nome from public.instrutores where tenant_id=${actor.tenantId}::uuid and active is not false
                and (${args.instrutorId ?? null}::uuid is null or id=${args.instrutorId ?? null}::uuid) order by nome,id limit 101`;
            const instructors = people.slice(0, 100);
            const ids = instructors.map((i: any) => i.id);
            const names = instructors.map((i: any) => i.nome.toLowerCase().trim());
            const rotinas = ids.length ? await tx`select instrutor_id "instrutorId",janelas from public.instrutor_rotinas where tenant_id=${actor.tenantId}::uuid and instrutor_id=any(${ids}::uuid[])` : [];
            const lessons = ids.length ? await tx`select a.id,a.data::text data,a.horario_inicio inicio,a.horario_fim fim,a.instrutor_id "instrutorId",a.nome_instrutor "nomeInstrutor"
                from public.aulas a where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date and a.status::text is distinct from 'cancelada'
                and (a.instrutor_id=any(${ids}::uuid[]) or (a.instrutor_id is null and lower(btrim(a.nome_instrutor))=any(${names}::text[])))` : [];
            const events = ids.length ? await tx`select e.id,e.date::text data,e.start_time inicio,e.end_time fim,e.instructor_id "instrutorId",e.type tipo,e.name nome
                from public.events e where e.tenant_id=${actor.tenantId}::uuid and e.date between ${de}::date and ${ate}::date
                and e.status is distinct from 'cancelado' and e.instructor_id=any(${ids}::uuid[])` : [];
            const calendar = await this.calendar(tx, actor, de, ate);
            const blocks: PlanningBlock[] = [...calendar.feriados, ...calendar.bloqueios].map((b: any) => ({ data: b.data, descricao: b.descricao }));
            const routineBy = new Map<string, RoutineWindow[]>(rotinas.map((r: any) => [r.instrutorId, r.janelas as RoutineWindow[]]));
            const nameBy = new Map(instructors.map((i: any) => [i.nome.toLowerCase().trim(), i.id]));
            const weeks = weeksInPeriod(de, ate);
            const now = saoPauloNow(this.clock());
            const stats = instructors.map((person: any) => {
                const saved = routineBy.get(person.id) ?? [];
                const windows = saved.length && !validateRoutine(saved) ? saved : [];
                const myLessons = lessons.filter((l: any) => l.instrutorId === person.id
                    || (l.instrutorId === null && nameBy.get(String(l.nomeInstrutor ?? '').toLowerCase().trim()) === person.id));
                const bookings: PlanningBooking[] = [
                    ...myLessons.map((l: any) => ({ id: l.id, data: l.data, inicio: l.inicio, fim: l.fim, descricao: 'Aula' })),
                    ...events.filter((e: any) => e.instrutorId === person.id)
                        .map((e: any) => ({ id: e.id, data: e.data, inicio: e.inicio, fim: e.fim, descricao: e.nome, diaInteiro: e.tipo === 'ferias' }))
                ];
                // Blocked days (holidays, blocks, full-day leave) are removed from capacity, not counted as work.
                const days = windows.length ? computeInstructorTurns({ from: de, to: ate, windows, pauses: protectedWorkBreaks(windows, []), bookings, blocks, simulated: [], now }) : [];
                const perWeek = new Map(weeks.map(w => [weekStartKey(w.inicio), { aulas: 0, minutosAulas: 0, minutosLivres: 0, minutosOcupados: 0 }]));
                for (const lesson of myLessons) {
                    const week = perWeek.get(weekStartKey(lesson.data));
                    if (week) { week.aulas++; week.minutosAulas += Math.max(0, planningMinutes(lesson.fim) - planningMinutes(lesson.inicio)); }
                }
                for (const day of days) {
                    if (day.bloqueios.length) continue;
                    const week = perWeek.get(weekStartKey(day.data));
                    if (!week) continue;
                    for (const turn of day.turnos) {
                        const minutes = planningMinutes(turn.fim) - planningMinutes(turn.inicio);
                        if (turn.status === 'disponivel') week.minutosLivres += minutes; else week.minutosOcupados += minutes;
                    }
                }
                return { person, hasRoutine: windows.length > 0, perWeek };
            });
            const semanas = weeks.map(week => ({ inicio: week.inicio, fim: week.fim,
                instrutores: stats.map(({ person, hasRoutine, perWeek }) => {
                    const w = perWeek.get(weekStartKey(week.inicio))!;
                    const capacidade = hasRoutine ? w.minutosLivres + w.minutosOcupados : null;
                    return { instrutorId: person.id, nome: person.nome, aulas: w.aulas, minutosAulas: w.minutosAulas,
                        minutosLivres: w.minutosLivres, capacidadeMinutos: capacidade, ocupacaoPercentual: occupancyPercent(w.minutosOcupados, capacidade) };
                }) }));
            return { periodo: { de, ate }, semanas, truncadoInstrutores: people.length > 100 };
        });
    }
    async indicadores(actorId: string, raw: unknown) {
        const args = indicadoresSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const today = this.today();
            const { de, ate } = this.monthOrDefault(args, today);
            const base = this.cargaBase(tx, actor, de, ate, undefined);
            const [totals] = await tx`select ${this.measures(tx)},
                count(*) filter (where i.id is null)::int "semInstrutor",
                count(*) filter (where a.data<${today}::date and a.status::text='agendada')::int "passadasPendentes",
                count(distinct i.id)::int "instrutoresComAulas"
                ${base}`;
            const statusRows = await tx`select a.status::text status,count(*)::int total from public.aulas a
                where a.tenant_id=${actor.tenantId}::uuid and a.data between ${de}::date and ${ate}::date group by a.status::text`;
            const turmaRows = await tx`select t.status::text status,count(*)::int total from public.turmas t where t.tenant_id=${actor.tenantId}::uuid group by t.status::text`;
            const [people] = await tx`select count(*)::int ativos from public.instrutores where tenant_id=${actor.tenantId}::uuid and active is not false`;
            const topInstrutores = (await this.cargaRanking(tx, actor, de, ate, undefined, 5)).map((r: any) => ({ ...r,
                instrutor: r.instrutor ?? 'Sem instrutor vinculado', minutos: Number(r.minutos ?? 0), horasAula: roundHours(Number(r.horasAula ?? 0)) }));
            const topCursos = await tx`select coalesce(cc.nome_curso,c.nome,a.nome_curso,'Sem curso') curso,${this.measures(tx)} ${base}
                group by 1 order by minutos desc nulls last,curso limit 5`;
            const calendar = await this.calendar(tx, actor, de, ate);
            const [events] = await tx`select count(*)::int total,count(*) filter (where e.type='ferias')::int ferias from public.events e
                where e.tenant_id=${actor.tenantId}::uuid and e.date between ${de}::date and ${ate}::date and e.status is distinct from 'cancelado'`;
            return { periodo: { de, ate },
                aulas: { total: totals.aulas, minutos: Number(totals.minutos ?? 0), horasAula: roundHours(Number(totals.horasAula ?? 0)),
                    porStatus: Object.fromEntries(statusRows.map((r: any) => [r.status, r.total])),
                    semInstrutor: totals.semInstrutor, passadasPendentes: totals.passadasPendentes },
                turmas: { porStatus: Object.fromEntries(turmaRows.map((r: any) => [r.status, r.total])) },
                instrutores: { ativos: people.ativos, comAulasNoPeriodo: totals.instrutoresComAulas },
                rankings: { instrutores: topInstrutores, cursos: topCursos.map((r: any) => ({ ...r, minutos: Number(r.minutos ?? 0), horasAula: roundHours(Number(r.horasAula ?? 0)) })) },
                calendario: { feriados: calendar.feriados.length, bloqueios: calendar.bloqueios.length, eventos: events.total, ferias: events.ferias } };
        });
    }
    async habilitacoes(actorId: string, raw: unknown) {
        const args = habilitacoesSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            if (args.instrutorId) await this.instructor(tx, actor, args.instrutorId);
            const rows = await tx`select i.id "instrutorId", i.nome instrutor,
                cc.id "cursoId", cc.nome_curso curso, h.todas_disciplinas "cursoInteiro",
                coalesce(jsonb_agg(d.nome_disciplina order by d.nome_disciplina) filter (where d.id is not null), '[]'::jsonb) disciplinas
                from public.instrutor_habilitacoes h
                join public.instrutores i on i.id=h.instrutor_id and i.tenant_id=${actor.tenantId}::uuid and i.active is not false
                join public.catalogo_cursos cc on cc.id=h.curso_id
                left join public.instrutor_habilitacao_disciplinas hd on hd.habilitacao_id=h.id
                left join public.disciplinas_curso d on d.id=hd.disciplina_id
                where h.tenant_id=${actor.tenantId}::uuid
                and (${args.instrutorId ?? null}::uuid is null or i.id=${args.instrutorId ?? null}::uuid)
                group by i.id,i.nome,cc.id,cc.nome_curso,h.todas_disciplinas
                order by i.nome,cc.nome_curso limit 1000`;
            const porInstrutor = new Map<string, any>();
            for (const r of rows) {
                if (!porInstrutor.has(r.instrutorId)) porInstrutor.set(r.instrutorId, { instrutorId: r.instrutorId, instrutor: r.instrutor, cursos: [] });
                porInstrutor.get(r.instrutorId).cursos.push({ cursoId: r.cursoId, curso: r.curso, cursoInteiro: r.cursoInteiro, disciplinas: r.cursoInteiro ? [] : r.disciplinas });
            }
            return { instrutores: [...porInstrutor.values()], truncado: rows.length >= 1000,
                observacao: 'Registro informativo: cursoInteiro=true cobre todas as disciplinas do curso (use consultar_disciplinas para listá-las). Ausência de registro não significa impedimento de lecionar.' };
        });
    }
}
