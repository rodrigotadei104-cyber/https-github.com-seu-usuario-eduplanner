import { planningMinutes, planningTime, subtract } from './instructorPlanning.js';
import type { RoutineWindow } from './instructorPlanning.js';
import { localDateKey } from './turmaChanges.js';
import { shiftDateKey, validDateKey } from './turmaReschedule.js';

export interface PeriodOptions { maxDays: number; defaultDays: number; futureOnly?: boolean; pastDays?: number }
export function resolvePeriod(raw: { de?: string; ate?: string }, today: string, options: PeriodOptions): { de: string; ate: string } {
    const de = raw.de ?? today;
    const ate = raw.ate ?? shiftDateKey(de, options.defaultDays - 1);
    if (!validDateKey(de) || !validDateKey(ate) || ate < de) throw new Error('Informe um período válido no formato AAAA-MM-DD.');
    const days = Math.round((Date.parse(`${ate}T00:00:00Z`) - Date.parse(`${de}T00:00:00Z`)) / 86400000) + 1;
    if (days > options.maxDays) throw new Error(`Consulte até ${options.maxDays} dias por vez. Reduza o período.`);
    if (options.futureOnly && de < today) throw new Error('Consulte um período futuro: a busca começa hoje ou depois.');
    if (options.pastDays !== undefined && de < shiftDateKey(today, -options.pastDays)) throw new Error(`Consulte no máximo ${options.pastDays} dias no passado.`);
    return { de, ate };
}
export function monthPeriod(today: string): { de: string; ate: string } {
    const [year, month] = today.split('-').map(Number);
    return { de: `${today.slice(0, 7)}-01`, ate: localDateKey(new Date(year, month, 0, 12)) };
}
export function weekStartKey(data: string): string {
    const weekday = new Date(`${data}T12:00:00`).getDay();
    return shiftDateKey(data, -((weekday + 6) % 7));
}
export function weeksInPeriod(de: string, ate: string): Array<{ inicio: string; fim: string }> {
    const weeks: Array<{ inicio: string; fim: string }> = [];
    let start = weekStartKey(de);
    while (start <= ate) {
        const end = shiftDateKey(start, 6);
        weeks.push({ inicio: start < de ? de : start, fim: end > ate ? ate : end });
        start = shiftDateKey(start, 7);
    }
    return weeks;
}
export interface FeriasRow { instrutorId: string; instrutor: string; data: string; nome: string }
export interface FeriasPeriod { instrutorId: string; instrutor: string; nome: string; de: string; ate: string; dias: number }
export function groupFeriasPeriods(rows: FeriasRow[]): FeriasPeriod[] {
    const result: FeriasPeriod[] = [];
    const sorted = [...rows].sort((a, b) => a.instrutorId.localeCompare(b.instrutorId) || a.nome.localeCompare(b.nome) || a.data.localeCompare(b.data));
    for (const row of sorted) {
        const last = result.at(-1);
        if (last && last.instrutorId === row.instrutorId && last.nome === row.nome && shiftDateKey(last.ate, 1) === row.data) {
            last.ate = row.data; last.dias++;
        } else result.push({ instrutorId: row.instrutorId, instrutor: row.instrutor, nome: row.nome, de: row.data, ate: row.data, dias: 1 });
    }
    return result;
}
export function roomFreeIntervals(windows: RoutineWindow[], occupied: Array<{ inicio: string; fim: string }>, blocked: boolean): Array<{ inicio: string; fim: string }> {
    if (blocked) return [];
    const busy = occupied.map(o => [planningMinutes(o.inicio), o.fim === '23:59' ? 1440 : planningMinutes(o.fim)] as [number, number]);
    const free = subtract(windows.map(w => [planningMinutes(w.inicio), planningMinutes(w.fim)] as [number, number]), busy);
    return free.filter(([a, b]) => b > a).map(([a, b]) => ({ inicio: planningTime(a), fim: planningTime(b) }));
}
export const roundHours = (value: number): number => Math.round(value * 1000) / 1000;
export const occupancyPercent = (occupied: number, capacity: number | null): number | null =>
    capacity === null || capacity <= 0 ? null : Math.round((occupied / capacity) * 100);
