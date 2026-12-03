import { z } from 'zod';
import { PlanningError, saoPauloNow, uuidPattern } from './security.js';
import type { Actor, PlanningStore } from './store.js';
import { parseInstructorPlanningData } from '../../utils/instructorPlanningData.js';
import { suggestedWorkPeriods, protectedWorkBreaks } from '../../utils/instructorTurns.js';
import { curriculumMinutes } from '../../utils/coursePlanning.js';
import { suggestMultiInstructorCourseSchedule, validateMultiInstructorCourseSessions } from '../../utils/multiInstructorCoursePlanning.js';
import type { MultiInstructorCoursePlanningInput } from '../../utils/multiInstructorCoursePlanning.js';
import { localDateKey } from '../../utils/turmaChanges.js';
import { shiftDateKey, validDateKey } from '../../utils/turmaReschedule.js';
import { planningDates, validateRoutine } from '../../utils/instructorPlanning.js';

// PostgreSQL accepts UUIDs with legacy version bits as well as RFC-generated IDs.
export const idSchema = z.string().regex(uuidPattern, 'Informe um identificador UUID válido.');
export const searchSchema = z.object({ busca: z.string().trim().max(100).default(''), pagina: z.number().int().min(0).max(1000).default(0) }).strict();
const daySchema = z.string().refine(validDateKey, 'Informe uma data válida no formato AAAA-MM-DD.');
export const windowSchema = z.object({ dia: z.number().int().min(0).max(6), inicio: z.string().regex(/^\d{2}:\d{2}$/), fim: z.string().regex(/^\d{2}:\d{2}$/) }).strict();
export const proposalSchema = z.object({
    cursoId: idSchema, instrutores: z.array(idSchema).min(1).max(100).refine(ids => new Set(ids).size === ids.length),
    permitidos: z.record(idSchema, z.array(idSchema).min(1).max(100)),
    numero: z.string().trim().min(1).max(80), sala: z.string().trim().min(1).max(160),
    procurarAPartir: daySchema.optional(), terminarAte: daySchema.optional(), datasExcluidas: z.array(daySchema).max(180).default([]),
    janelas: z.record(idSchema, z.array(windowSchema).max(28)).optional()
}).strict();
export type ProposalParameters = z.infer<typeof proposalSchema>;
export class PlanningService {
    constructor(readonly store: PlanningStore, private clock = () => new Date()) {}
    async courses(actorId: string, raw: unknown) {
        const args = searchSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const rows = await tx`select id,nome_curso nome,carga_total_horas "cargaHoras",coalesce(nullif(tipo_hora_min,''),'60') "minutosPorHora"
                from public.catalogo_cursos where tenant_id=${actor.tenantId}::uuid and ativo is true and nome_curso ilike ${`%${args.busca}%`}
                order by nome_curso,id limit 26 offset ${args.pagina * 25}`;
            return { cursos: rows.slice(0, 25), proximaPagina: rows.length > 25 ? args.pagina + 1 : null };
        });
    }
    async instructors(actorId: string, raw: unknown) {
        const args = searchSchema.parse(raw);
        return this.store.read(actorId, async (tx, actor) => {
            const rows = await tx`select id,nome from public.instrutores where tenant_id=${actor.tenantId}::uuid and active is not false and nome ilike ${`%${args.busca}%`}
                order by nome,id limit 26 offset ${args.pagina * 25}`;
            return { instrutores: rows.slice(0, 25), proximaPagina: rows.length > 25 ? args.pagina + 1 : null };
        });
    }
    async subjects(actorId: string, courseId: string) {
        idSchema.parse(courseId);
        return this.store.read(actorId, async (tx, actor) => {
            const [course] = await tx`select id,nome_curso nome,carga_total_horas "cargaHoras",coalesce(nullif(tipo_hora_min,''),'60') "minutosPorHora"
                from public.catalogo_cursos where id=${courseId}::uuid and tenant_id=${actor.tenantId}::uuid and ativo is true`;
            if (!course) throw new PlanningError(404, 'Curso não encontrado nesta unidade.');
            const subjects = await tx`select id,nome_disciplina nome,carga_horas "cargaHoras",ordem from public.disciplinas_curso
                where curso_id=${courseId}::uuid and tenant_id=${actor.tenantId}::uuid order by ordem nulls last,id`;
            return { curso: course, disciplinas: subjects, orientacao: 'Peça ao usuário os instrutores permitidos de cada disciplina antes de gerar uma proposta. Não deduza habilitações.' };
        });
    }
    async load(tx: any, actor: Actor, args: ProposalParameters, now: Date) {
        const today = localDateKey(now), from = args.procurarAPartir || today, to = args.terminarAte || shiftDateKey(from, 179);
        planningDates(from, to);
        if (from < today) throw new PlanningError(400, 'A busca deve começar hoje ou em uma data futura.');
        if (args.janelas && Object.keys(args.janelas).some(id => !args.instrutores.includes(id))) throw new PlanningError(400, 'Há horários de um instrutor não selecionado.');
        let course: MultiInstructorCoursePlanningInput['course'];
        let subjects: MultiInstructorCoursePlanningInput['subjects'];
        let roomBookings: MultiInstructorCoursePlanningInput['roomBookings'];
        const people = [], names = new Map<string, string>(), references: Record<string, any> = {};
        for (const id of args.instrutores) {
            const [person] = await tx`select id,nome from public.instrutores where id=${id}::uuid and tenant_id=${actor.tenantId}::uuid and active is not false`;
            if (!person) throw new PlanningError(404, 'Instrutor indisponível nesta unidade.');
            const [{ result: base }] = await tx`select public.consultar_base_cronograma(${args.cursoId}::uuid,${id}::uuid,${from}::date,${to}::date,${args.sala}) result`;
            const c = base?.curso;
            if (!c || c.id !== args.cursoId || c.tenant_id !== actor.tenantId || c.ativo !== true || !Array.isArray(base.disciplinas) || !Array.isArray(base.sala))
                throw new PlanningError(503, 'A consulta retornou dados incompletos.');
            course = { id: c.id, tenantId: c.tenant_id, nomeCurso: c.nome_curso, cargaTotalHoras: Number(c.carga_total_horas), tipoHoraMin: c.tipo_hora_min, ativo: true };
            subjects = base.disciplinas.map((d: any) => ({ id: d.id, tenantId: d.tenant_id, cursoId: d.curso_id, nomeDisciplina: d.nome_disciplina,
                cargaHoras: Number(d.carga_horas), tipoDisciplina: d.tipo_disciplina, ordem: d.ordem }));
            curriculumMinutes(course, subjects!);
            roomBookings = base.sala;
            const planning = parseInstructorPlanningData(base.planejamento);
            const reference = suggestedWorkPeriods(planning.routine.janelas, planning.history, planning.historyFrom, planning.historyTo);
            const windows = args.janelas?.[id] ?? reference.windows;
            const invalid = validateRoutine(windows); if (invalid) throw new PlanningError(400, invalid);
            references[id] = { janelas: windows, origem: args.janelas?.[id] ? 'Horários definidos para esta proposta' : reference.source };
            names.set(id, person.nome);
            people.push({ id, tenantId: actor.tenantId, windows, pauses: protectedWorkBreaks(planning.routine.janelas, planning.routine.pausas),
                bookings: planning.bookings, blocks: planning.blocks });
        }
        const input: MultiInstructorCoursePlanningInput = { course: course!, subjects: subjects!, from, to,
            instructors: people, permittedInstructorsBySubject: args.permitidos, roomBookings: roomBookings!, excludedDates: args.datasExcluidas, now };
        return { input, names, references };
    }
    async propose(actorId: string, raw: unknown) {
        const args = proposalSchema.parse(raw);
        return this.store.saveProposal(actorId, async (tx, actor, id) => {
            const { input, names, references } = await this.load(tx, actor, args, saoPauloNow(this.clock()));
            const proposal = suggestMultiInstructorCourseSchedule(input);
            if (!proposal.missingMinutes) {
                const errors = validateMultiInstructorCourseSessions(input, proposal.sessions);
                if (errors.length) throw new PlanningError(409, errors.join(' '));
            }
            const request = { id, curso: args.cursoId, instrutores: args.instrutores, permitidos: args.permitidos, referencias: references,
                numero: args.numero, sala: args.sala, inicioBusca: input.from, fimBusca: input.to, aulas: proposal.sessions,
                datasExcluidas: args.datasExcluidas };
            let snapshot: any = null;
            if (!proposal.missingMinutes) {
                const [{ result }] = await tx`select public.conferir_cronograma_equipe(${tx.json(request)},false,null) result`;
                if (result?.applied !== false || result.count !== proposal.sessions.length || !result.snapshot) throw new PlanningError(503, 'Conferência incompleta.');
                snapshot = result.snapshot;
            }
            const presentation = { curso: input.course.nomeCurso, numero: args.numero, sala: args.sala,
                requiredMinutes: proposal.requiredMinutes, allocatedMinutes: proposal.allocatedMinutes, missingMinutes: proposal.missingMinutes,
                minutesPerHour: curriculumMinutes(input.course, input.subjects).minutesPerHour,
                periodoBusca: { de: input.from, ate: input.to }, datasExcluidas: args.datasExcluidas,
                instrutores: proposal.instructorMinutes.map(i => ({ ...i, nome: names.get(i.instrutorId), referencia: references[i.instrutorId] })),
                disciplinas: input.subjects.map(d => ({ id: d.id, nome: d.nomeDisciplina, cargaHoras: d.cargaHoras,
                    permitidos: args.permitidos[d.id].map(id => ({ id, nome: names.get(id) })) })),
                aulas: proposal.sessions.map(s => ({ ...s, instrutor: names.get(s.instrutorId), disciplina: input.subjects.find(d => d.id === s.disciplinaId)!.nomeDisciplina })),
                aviso: 'Proposta sem reserva de horários. A criação exige revisão e confirmação no EduPlanner; conflitos serão reconferidos.' };
            return { request, snapshot, presentation };
        });
    }
    async confirm(actorId: string, id: string, version: string) {
        return this.store.confirm(actorId, idSchema.parse(id), z.string().regex(/^[a-f0-9]{64}$/).parse(version), async (tx, actor, request) => {
            const args = proposalSchema.parse({ cursoId: request.curso, instrutores: request.instrutores, permitidos: request.permitidos,
                numero: request.numero, sala: request.sala, procurarAPartir: request.inicioBusca, terminarAte: request.fimBusca,
                datasExcluidas: request.datasExcluidas || [], janelas: Object.fromEntries(Object.entries(request.referencias).map(([id, r]: [string, any]) => [id, r.janelas])) });
            const { input } = await this.load(tx, actor, args, saoPauloNow(this.clock()));
            const errors = validateMultiInstructorCourseSessions(input, request.aulas);
            if (errors.length) throw new PlanningError(409, `${errors.join(' ')} Gere e aprove uma nova proposta.`);
        });
    }
}
