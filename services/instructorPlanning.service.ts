import { supabase } from '../lib/supabase';
import { tenantService } from './tenant.service';
import { permissionService } from './permission.service';
import { validateRoutine, planningDates } from '../utils/instructorPlanning';
import type { RoutineWindow } from '../utils/instructorPlanning';
import { parseInstructorPlanningData, parseInstructorRoutine as routine } from '../utils/instructorPlanningData';
import type { InstructorRoutine, InstructorPlanningData } from '../utils/instructorPlanningData';
export { parseInstructorPlanningData } from '../utils/instructorPlanningData';
export type { InstructorRoutine, InstructorPlanningData } from '../utils/instructorPlanningData';
const fail = (error: { code?: string; message?: string }) => {
    if (['PGRST202','PGRST205','42883','42P01'].includes(error.code || '')) return new Error('O simulador ainda não está habilitado no banco. Nenhuma aula foi alterada.');
    return new Error(error.message || 'Não foi possível consultar a agenda completa. Tente atualizar a consulta.');
};
export const instructorPlanningService = {
    async load(instructorId: string, from: string, to: string): Promise<InstructorPlanningData> {
        tenantService.getCurrentTenantId(); planningDates(from, to);
        const { data, error } = await supabase.rpc('consultar_planejamento_instrutor', { p_instrutor: instructorId, p_inicio: from, p_fim: to });
        if (error) throw fail(error);
        return parseInstructorPlanningData(data);
    },
    async save(instructorId: string, windows: RoutineWindow[], version: string | null, pauses:RoutineWindow[]=[]): Promise<InstructorRoutine> {
        tenantService.getCurrentTenantId();
        if (!await permissionService.checkPermission('MANAGE_REGISTRATIONS','RotinaInstrutor')) throw new Error('Você não tem permissão para salvar a rotina da unidade.');
        const errorText = validateRoutine(windows); if (errorText) throw new Error(errorText);
        const pauseError=validateRoutine(pauses);if(pauseError)throw new Error(pauseError);
        const { data, error } = await supabase.rpc('salvar_rotina_instrutor', { p_instrutor: instructorId, p_janelas: windows, p_version: version, p_pausas:pauses });
        if (error) throw fail(error);
        return routine(data);
    }
};
