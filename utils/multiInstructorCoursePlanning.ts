import type { CoursePlanningInput, CourseSession } from './coursePlanning.js';
import { curriculumMinutes } from './coursePlanning.js';
import type { PlanningBooking, PlanningBlock, RoutineWindow } from './instructorPlanning.js';
import { planningDates, planningMinutes, planningTime } from './instructorPlanning.js';
import { computeInstructorTurns } from './instructorTurns.js';
import { validDateKey } from './turmaReschedule.js';

export interface CourseInstructorAvailability {
    id: string;
    tenantId: string;
    windows: RoutineWindow[];
    pauses: RoutineWindow[];
    bookings: PlanningBooking[];
    blocks: PlanningBlock[];
}

export interface MultiInstructorCoursePlanningInput extends Pick<CoursePlanningInput,
    'course' | 'subjects' | 'from' | 'to' | 'excludedDates' | 'now'> {
    instructors: CourseInstructorAvailability[];
    // Explicit for every subject. An omitted subject never means "any instructor".
    permittedInstructorsBySubject: Record<string, string[]>;
    roomBookings: PlanningBooking[];
}

export interface MultiInstructorCourseSession extends CourseSession { instrutorId: string }
export interface MultiInstructorCourseProposal {
    sessions: MultiInstructorCourseSession[];
    requiredMinutes: number;
    allocatedMinutes: number;
    missingMinutes: number;
    instructorMinutes: Array<{ instrutorId: string; minutes: number }>;
}

interface FreeTurn { data: string; start: number; end: number; instrutorId: string }

function prepare(input: MultiInstructorCoursePlanningInput) {
    const curriculum = curriculumMinutes(input.course, input.subjects);
    planningDates(input.from, input.to);
    if (input.course.ativo !== true) throw new Error('Selecione um curso ativo.');
    const instructors = input.instructors;
    if (!Array.isArray(instructors) || !instructors.length
        || instructors.some(i => !i || typeof i.id !== 'string' || !i.id.trim() || i.tenantId !== input.course.tenantId)
        || new Set(instructors.map(i => i.id)).size !== instructors.length)
        throw new Error('Selecione instrutores distintos desta unidade.');
    const allowed = input.permittedInstructorsBySubject;
    if (!allowed || typeof allowed !== 'object' || Array.isArray(allowed)
        || Object.keys(allowed).some(id => !curriculum.loads.some(l => l.subject.id === id)))
        throw new Error('Confira os instrutores permitidos de cada disciplina.');
    for (const { subject } of curriculum.loads) {
        const ids = Object.hasOwn(allowed, subject.id) ? allowed[subject.id] : null;
        if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length
            || ids.some(id => !instructors.some(i => i.id === id)))
            throw new Error('Defina os instrutores permitidos de todas as disciplinas antes de sugerir.');
    }
    if (!Array.isArray(input.roomBookings)
        || (input.excludedDates && (!Array.isArray(input.excludedDates) || input.excludedDates.some(d => !validDateKey(d)))))
        throw new Error('Confira a consulta da sala e as datas excluídas.');
    const now = input.now ?? new Date();
    if (!Number.isFinite(now.getTime())) throw new Error('A data de referência é inválida.');
    const excluded = new Set(input.excludedDates || []);
    const turns: FreeTurn[] = [];
    for (const instructor of instructors) {
        // Missing agenda data must fail, rather than making a person look free.
        if (!Array.isArray(instructor.bookings) || !Array.isArray(instructor.blocks)
            || !Array.isArray(instructor.pauses) || !Array.isArray(instructor.windows))
            throw new Error('A agenda de um instrutor está incompleta. Atualize a consulta.');
        for (const booking of [...instructor.bookings, ...input.roomBookings]) {
            if (!booking || !validDateKey(booking.data)) throw new Error('A consulta contém um compromisso com data inválida.');
        }
        if (instructor.blocks.some(b => !b || !validDateKey(b.data))) throw new Error('O calendário de um instrutor está incompleto.');
        const days = computeInstructorTurns({ ...instructor, from: input.from, to: input.to,
            bookings: [...instructor.bookings, ...input.roomBookings], simulated: [], now });
        for (const day of days) if (!excluded.has(day.data)) {
            for (const turn of day.turnos) if (turn.status === 'disponivel') {
                turns.push({ data: day.data, start: planningMinutes(turn.inicio), end: planningMinutes(turn.fim), instrutorId: instructor.id });
            }
        }
    }
    return { ...curriculum, turns };
}

/** One sequential cohort: instructors never multiply the course's total hours. */
export function suggestMultiInstructorCourseSchedule(input: MultiInstructorCoursePlanningInput): MultiInstructorCourseProposal {
    const { loads, requiredMinutes, turns } = prepare(input);
    const sessions: MultiInstructorCourseSession[] = [];
    const totals = new Map(input.instructors.map(i => [i.id, 0]));
    let cursorDate = input.from, cursorMinute = 0, allocatedMinutes = 0;
    for (const { subject, minutes: required } of loads) {
        let remaining = required;
        const permitted = new Set(input.permittedInstructorsBySubject[subject.id]);
        while (remaining > 0) {
            const candidates = turns.filter(t => permitted.has(t.instrutorId) && t.data >= cursorDate)
                .map(t => ({ ...t, start: t.data === cursorDate ? Math.max(cursorMinute, t.start) : t.start }))
                .filter(t => t.end > t.start)
                .sort((a, b) => a.data.localeCompare(b.data) || a.start - b.start || b.end - a.end
                    || totals.get(a.instrutorId)! - totals.get(b.instrutorId)! || a.instrutorId.localeCompare(b.instrutorId));
            const turn = candidates[0];
            if (!turn) break;
            const amount = Math.min(turn.end - turn.start, remaining);
            sessions.push({ data: turn.data, inicio: planningTime(turn.start), fim: planningTime(turn.start + amount),
                disciplinaId: subject.id, instrutorId: turn.instrutorId });
            if (sessions.length > 500) throw new Error('A proposta excede 500 aulas. Revise os períodos antes de planejar.');
            totals.set(turn.instrutorId, totals.get(turn.instrutorId)! + amount);
            allocatedMinutes += amount;
            remaining -= amount;
            cursorDate = turn.data;
            cursorMinute = turn.start + amount;
        }
        // Do not advance to the next subject while this one is incomplete.
        if (remaining) break;
    }
    return { sessions, requiredMinutes, allocatedMinutes, missingMinutes: requiredMinutes - allocatedMinutes,
        instructorMinutes: input.instructors.map(i => ({ instrutorId: i.id, minutes: totals.get(i.id)! })) };
}

/** Validate edited proposals as well as generated ones; never trust an AI's arithmetic. */
export function validateMultiInstructorCourseSessions(input: MultiInstructorCoursePlanningInput, sessions: MultiInstructorCourseSession[]): string[] {
    const { loads, turns } = prepare(input);
    if (!Array.isArray(sessions) || !sessions.length || sessions.length > 500) return ['A proposta deve conter de 1 a 500 aulas.'];
    const errors = new Set<string>(), totals = new Map<string, number>();
    const valid: MultiInstructorCourseSession[] = [];
    for (const row of sessions) {
        if (!row || !validDateKey(row.data) || row.data < input.from || row.data > input.to
            || typeof row.inicio !== 'string' || typeof row.fim !== 'string'
            || row.inicio.length !== 5 || row.fim.length !== 5
            || !Number.isFinite(planningMinutes(row.inicio)) || !Number.isFinite(planningMinutes(row.fim))
            || planningMinutes(row.fim) <= planningMinutes(row.inicio)) {
            errors.add('Há data ou horário inválido na proposta.'); continue;
        }
        valid.push(row);
        const subject = loads.find(l => l.subject.id === row.disciplinaId);
        if (!subject) errors.add('Há uma disciplina que não pertence ao curso.');
        else if (!input.permittedInstructorsBySubject[subject.subject.id].includes(row.instrutorId))
            errors.add('Há aula atribuída a um instrutor não permitido para a disciplina.');
        totals.set(row.disciplinaId, (totals.get(row.disciplinaId) || 0) + planningMinutes(row.fim) - planningMinutes(row.inicio));
        if (!turns.some(t => t.instrutorId === row.instrutorId && t.data === row.data
            && t.start <= planningMinutes(row.inicio) && t.end >= planningMinutes(row.fim)))
            errors.add('Há aula fora dos turnos livres do instrutor ou da sala. Atualize a proposta.');
    }
    const sorted = valid.sort((a, b) => a.data.localeCompare(b.data) || a.inicio.localeCompare(b.inicio));
    const rank = new Map(loads.map((l, index) => [l.subject.id, index]));
    let previousRank = -1;
    for (let i = 0; i < sorted.length; i++) {
        const row = sorted[i], order = rank.get(row.disciplinaId);
        if (i && row.data === sorted[i - 1].data && row.inicio < sorted[i - 1].fim)
            errors.add('Há aulas sobrepostas da mesma turma, mesmo com instrutores diferentes.');
        if (order !== undefined) {
            if (order < previousRank) errors.add('A proposta deve respeitar a sequência das disciplinas do curso.');
            previousRank = Math.max(previousRank, order);
        }
    }
    for (const { subject, minutes } of loads) if (totals.get(subject.id) !== minutes)
        errors.add('A carga distribuída deve corresponder à carga de cada disciplina.');
    return [...errors];
}
