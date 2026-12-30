// ============================================
// HABILITAÇÃO SERVICE
// Cadastro informativo do que cada instrutor pode lecionar (por curso do
// catálogo novo, com curso inteiro ou subconjunto de disciplinas).
//
// NÃO BLOQUEIA nada: este serviço apenas lê/grava o cadastro. Nenhum fluxo de
// escala, aula, turma ou registro de curso consulta estas habilitações como
// trava. Instrutor sem habilitação registrada continua escalável normalmente.
// ============================================

import { supabase } from '../lib/supabase';
import { tenantService } from './tenant.service';
import { permissionService } from './permission.service';
import { auditService } from './audit.service';
import { InstrutorHabilitacao, HabilitacaoCursoInput } from '../types';

export interface ServiceResult<T = unknown> {
    success: boolean;
    error?: string;
    data?: T;
}

export const habilitacaoService = {
    /**
     * Resolve o instrutor vinculado ao login atual (qualquer papel).
     * Retorna null se o usuário não estiver vinculado a nenhum instrutor.
     */
    async getMyInstrutorId(): Promise<string | null> {
        const { data: { session } } = await supabase.auth.getSession();
        if (!session?.user) return null;

        const { data, error } = await supabase
            .from('instrutores')
            .select('id')
            .eq('user_id', session.user.id)
            .eq('active', true)
            .maybeSingle();

        if (error) return null;
        return data?.id ?? null;
    },

    /**
     * Lista as habilitações de um instrutor (curso inteiro ou disciplinas).
     */
    async listByInstrutor(instrutorId: string): Promise<InstrutorHabilitacao[]> {
        const { data: habs, error } = await supabase
            .from('instrutor_habilitacoes')
            .select('*')
            .eq('instrutor_id', instrutorId);

        if (error) throw error;
        if (!habs || habs.length === 0) return [];

        const { data: discs, error: discError } = await supabase
            .from('instrutor_habilitacao_disciplinas')
            .select('habilitacao_id, disciplina_id')
            .eq('instrutor_id', instrutorId);

        if (discError) throw discError;

        const porHab = new Map<string, string[]>();
        (discs || []).forEach((d: any) => {
            const list = porHab.get(d.habilitacao_id) || [];
            list.push(d.disciplina_id);
            porHab.set(d.habilitacao_id, list);
        });

        return habs.map((h: any) => ({
            id: h.id,
            tenantId: h.tenant_id,
            instrutorId: h.instrutor_id,
            cursoId: h.curso_id,
            todasDisciplinas: h.todas_disciplinas,
            disciplinasIds: h.todas_disciplinas ? [] : (porHab.get(h.id) || [])
        }));
    },

    /**
     * Substitui o conjunto de habilitações do instrutor (gravação atômica via RPC).
     * Permitido para admin/editor ou para o instrutor vinculado ao próprio login.
     * A trava real é o RLS; aqui fazemos a checagem de UI e o log de auditoria.
     */
    async saveForInstrutor(
        instrutorId: string,
        grants: HabilitacaoCursoInput[]
    ): Promise<ServiceResult> {
        const isManager = permissionService.canManageHabilitacoes();
        const myInstrutorId = await this.getMyInstrutorId();
        const isOwn = !!myInstrutorId && myInstrutorId === instrutorId;

        if (!isManager && !isOwn) {
            return { success: false, error: 'Permissão negada.' };
        }

        const { data: instrutor, error: fetchError } = await supabase
            .from('instrutores')
            .select('tenant_id, nome')
            .eq('id', instrutorId)
            .single();

        if (fetchError || !instrutor) {
            return { success: false, error: 'Instrutor não encontrado.' };
        }

        const tenantValid = await tenantService.validateTenantAccess(instrutor.tenant_id, 'instrutor', instrutorId);
        if (!tenantValid) {
            return { success: false, error: 'Acesso negado.' };
        }

        const { error } = await supabase.rpc('salvar_habilitacoes_instrutor', {
            p_instrutor_id: instrutorId,
            p_grants: grants.map(g => ({
                cursoId: g.cursoId,
                todasDisciplinas: g.todasDisciplinas,
                disciplinasIds: g.todasDisciplinas ? [] : g.disciplinasIds
            }))
        });

        if (error) {
            return { success: false, error: error.message };
        }

        await auditService.log({
            action: 'UPDATE',
            entity: 'habilitacao_instrutor',
            entityId: instrutorId,
            details: {
                nome: instrutor.nome,
                cursos: grants.length,
                modo: isManager ? 'gestor' : 'proprio_instrutor'
            },
            result: 'success'
        });

        return { success: true };
    }
};
