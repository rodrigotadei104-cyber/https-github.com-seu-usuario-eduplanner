import { validateRoutine } from './instructorPlanning.js';
import { validDateKey } from './turmaReschedule.js';
import type { RoutineWindow, PlanningBooking, PlanningBlock } from './instructorPlanning.js';

export interface InstructorRoutine { janelas: RoutineWindow[]; pausas: RoutineWindow[]; updated_at: string | null }
export interface InstructorPlanningData {
    routine: InstructorRoutine; bookings: PlanningBooking[]; history: PlanningBooking[]; blocks: PlanningBlock[];
    loadedAt: string; historyFrom: string; historyTo: string; legacyCount: number;
}
function bookings(value: unknown): PlanningBooking[] {
    if (!Array.isArray(value)) throw new Error('Agenda incompleta. Atualize a consulta.');
    return value.map(row => {
        if (!row || typeof row.id !== 'string' || !validDateKey(row.data)) throw new Error('A agenda retornou registros inválidos. Confira o cadastro.');
        return { id: row.id, data: row.data, inicio: String(row.inicio || ''), fim: String(row.fim || ''), descricao: String(row.descricao || 'Compromisso'), diaInteiro: row.diaInteiro === true, protegido:row.protegido===true };
    });
}
export function parseInstructorRoutine(value: unknown): InstructorRoutine {
    if (value === null) return { janelas: [], pausas: [], updated_at: null };
    const row = value as InstructorRoutine;
    if (!row || validateRoutine(row.janelas) || validateRoutine(row.pausas||[]) || typeof row.updated_at !== 'string') throw new Error('Rotina recebida inválida. Confira o cadastro antes de simular.');
    return { janelas: row.janelas, pausas: row.pausas||[], updated_at: row.updated_at };
}
export function parseInstructorPlanningData(data: any): InstructorPlanningData {
    if (!data || typeof data.loaded_at !== 'string' || !Number.isFinite(Date.parse(data.loaded_at)) || !validDateKey(data.history_from) || !validDateKey(data.history_to)
        || !Array.isArray(data.feriados) || !Array.isArray(data.bloqueios)) throw new Error('Consulta incompleta. Atualize a agenda.');
    const blocks = [...data.feriados, ...data.bloqueios];
    if (blocks.some(b => !validDateKey(b?.data) || typeof b?.descricao !== 'string')) throw new Error('Calendário incompleto. Atualize a consulta.');
    return { routine: parseInstructorRoutine(data.routine), bookings: [...bookings(data.aulas), ...bookings(data.eventos).filter(e=>!e.protegido)], history: bookings(data.historico),
        blocks, loadedAt: data.loaded_at, historyFrom: data.history_from, historyTo: data.history_to,
        legacyCount: data.aulas.filter((a: { legacy?: boolean }) => a.legacy === true).length };
}
