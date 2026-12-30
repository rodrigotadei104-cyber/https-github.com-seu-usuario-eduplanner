-- ============================================
-- HABILITAÇÕES DE INSTRUTOR (fase 1: cadastro + tela)
-- ============================================
-- Registro informativo do que cada instrutor pode lecionar, por curso do
-- catálogo novo (catalogo_cursos), com opção de curso inteiro ou um subconjunto
-- de disciplinas (disciplinas_curso).
--
-- GARANTIA DE NÃO BLOQUEIO: estas tabelas são puramente descritivas. Nenhuma
-- trigger, constraint ou FK em aulas/turmas/cursos depende delas. A ausência de
-- habilitação registrada NÃO impede escalar instrutor nem registrar cursos.
-- Nada no fluxo de escala/cadastro é alterado por esta migração.
-- ============================================

-- 1. VÍNCULO LOGIN -> INSTRUTOR
-- Um usuário de login (public.users) pode ser vinculado a um instrutor do
-- cadastro. O admin/editor faz o vínculo; o instrutor vinculado edita as
-- próprias habilitações pelo seu login (qualquer papel, inclusive viewer).
ALTER TABLE public.instrutores
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES public.users(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_instrutores_user
    ON public.instrutores(user_id) WHERE user_id IS NOT NULL;

-- 2. HABILITAÇÃO POR CURSO
-- todas_disciplinas = true  -> instrutor habilitado para TODAS as disciplinas
--                              do curso (presentes e futuras).
-- todas_disciplinas = false -> habilitado apenas para as disciplinas listadas
--                              em instrutor_habilitacao_disciplinas.
CREATE TABLE IF NOT EXISTS public.instrutor_habilitacoes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    instrutor_id UUID NOT NULL REFERENCES public.instrutores(id) ON DELETE CASCADE,
    curso_id UUID NOT NULL REFERENCES public.catalogo_cursos(id) ON DELETE CASCADE,
    todas_disciplinas BOOLEAN NOT NULL DEFAULT true,
    criado_por UUID REFERENCES public.users(id),
    atualizado_por UUID REFERENCES public.users(id),
    created_at TIMESTAMPTZ DEFAULT now(),
    updated_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE (instrutor_id, curso_id)
);

CREATE INDEX IF NOT EXISTS idx_habilitacoes_tenant ON public.instrutor_habilitacoes(tenant_id);
CREATE INDEX IF NOT EXISTS idx_habilitacoes_instrutor ON public.instrutor_habilitacoes(instrutor_id);
CREATE INDEX IF NOT EXISTS idx_habilitacoes_curso ON public.instrutor_habilitacoes(curso_id);

-- 3. DISCIPLINAS ESPECÍFICAS (somente quando todas_disciplinas = false)
-- instrutor_id e tenant_id são desnormalizados para simplificar o RLS (sem join).
CREATE TABLE IF NOT EXISTS public.instrutor_habilitacao_disciplinas (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
    habilitacao_id UUID NOT NULL REFERENCES public.instrutor_habilitacoes(id) ON DELETE CASCADE,
    instrutor_id UUID NOT NULL REFERENCES public.instrutores(id) ON DELETE CASCADE,
    disciplina_id UUID NOT NULL REFERENCES public.disciplinas_curso(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT now(),
    UNIQUE (habilitacao_id, disciplina_id)
);

CREATE INDEX IF NOT EXISTS idx_hab_disc_tenant ON public.instrutor_habilitacao_disciplinas(tenant_id);
CREATE INDEX IF NOT EXISTS idx_hab_disc_habilitacao ON public.instrutor_habilitacao_disciplinas(habilitacao_id);
CREATE INDEX IF NOT EXISTS idx_hab_disc_instrutor ON public.instrutor_habilitacao_disciplinas(instrutor_id);
CREATE INDEX IF NOT EXISTS idx_hab_disc_disciplina ON public.instrutor_habilitacao_disciplinas(disciplina_id);

-- 4. FUNÇÃO AUXILIAR: instrutor vinculado ao login atual
-- Linguagem SQL (statement único) para ser compatível com aplicação via exec_sql.
CREATE OR REPLACE FUNCTION public.get_current_instrutor_id()
RETURNS UUID
LANGUAGE sql
SECURITY DEFINER
AS $$
    SELECT id FROM public.instrutores WHERE user_id = auth.uid()
$$;

-- 5. ROW LEVEL SECURITY
ALTER TABLE public.instrutor_habilitacoes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instrutor_habilitacoes FORCE ROW LEVEL SECURITY;

ALTER TABLE public.instrutor_habilitacao_disciplinas ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.instrutor_habilitacao_disciplinas FORCE ROW LEVEL SECURITY;

-- POLÍTICAS: HABILITAÇÕES (por curso)
-- Leitura e escrita dentro da unidade, desde que:
--   (a) o usuário seja admin/editor, OU
--   (b) o registro seja do instrutor vinculado ao próprio login.
DROP POLICY IF EXISTS "Tenant isolation for instrutor_habilitacoes" ON public.instrutor_habilitacoes;
CREATE POLICY "Tenant isolation for instrutor_habilitacoes"
    ON public.instrutor_habilitacoes FOR ALL
    USING (
        tenant_id = public.get_current_tenant_id()
        AND (
            EXISTS (
                SELECT 1 FROM public.users
                WHERE id = auth.uid() AND role IN ('admin', 'editor')
            )
            OR instrutor_id = public.get_current_instrutor_id()
        )
    )
    WITH CHECK (
        tenant_id = public.get_current_tenant_id()
        AND (
            EXISTS (
                SELECT 1 FROM public.users
                WHERE id = auth.uid() AND role IN ('admin', 'editor')
            )
            OR instrutor_id = public.get_current_instrutor_id()
        )
    );

-- POLÍTICAS: HABILITAÇÕES (disciplinas específicas)
DROP POLICY IF EXISTS "Tenant isolation for instrutor_habilitacao_disciplinas" ON public.instrutor_habilitacao_disciplinas;
CREATE POLICY "Tenant isolation for instrutor_habilitacao_disciplinas"
    ON public.instrutor_habilitacao_disciplinas FOR ALL
    USING (
        tenant_id = public.get_current_tenant_id()
        AND (
            EXISTS (
                SELECT 1 FROM public.users
                WHERE id = auth.uid() AND role IN ('admin', 'editor')
            )
            OR instrutor_id = public.get_current_instrutor_id()
        )
    )
    WITH CHECK (
        tenant_id = public.get_current_tenant_id()
        AND (
            EXISTS (
                SELECT 1 FROM public.users
                WHERE id = auth.uid() AND role IN ('admin', 'editor')
            )
            OR instrutor_id = public.get_current_instrutor_id()
        )
    );

-- 6. GRAVAÇÃO ATÔMICA DAS HABILITAÇÕES DE UM INSTRUTOR
-- Substitui o conjunto de habilitações do instrutor numa única transação.
-- SECURITY INVOKER (padrão): o RLS acima continua valendo dentro da função, ou
-- seja, um viewer só consegue gravar as próprias habilitações; admin/editor
-- gravam as de qualquer instrutor da unidade. Não há bypass de permissão.
-- p_grants: [{"cursoId": uuid, "todasDisciplinas": bool, "disciplinasIds": [uuid]}]
CREATE OR REPLACE FUNCTION public.salvar_habilitacoes_instrutor(
    p_instrutor_id UUID,
    p_grants JSONB
)
RETURNS VOID
LANGUAGE plpgsql
AS $$
DECLARE
    v_tenant UUID := public.get_current_tenant_id();
    v_uid UUID := auth.uid();
    v_grant JSONB;
    v_hab_id UUID;
    v_disc UUID;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'Não autenticado';
    END IF;

    -- Confirma que o instrutor pertence à unidade atual.
    IF NOT EXISTS (
        SELECT 1 FROM public.instrutores
        WHERE id = p_instrutor_id AND tenant_id = v_tenant
    ) THEN
        RAISE EXCEPTION 'Instrutor não encontrado nesta unidade';
    END IF;

    -- Substituição atômica: remove o conjunto anterior (cascade nas disciplinas).
    DELETE FROM public.instrutor_habilitacoes WHERE instrutor_id = p_instrutor_id;

    FOR v_grant IN SELECT * FROM jsonb_array_elements(COALESCE(p_grants, '[]'::jsonb))
    LOOP
        INSERT INTO public.instrutor_habilitacoes
            (tenant_id, instrutor_id, curso_id, todas_disciplinas, criado_por, atualizado_por)
        VALUES
            (v_tenant, p_instrutor_id, (v_grant->>'cursoId')::uuid,
             COALESCE((v_grant->>'todasDisciplinas')::boolean, true), v_uid, v_uid)
        RETURNING id INTO v_hab_id;

        IF COALESCE((v_grant->>'todasDisciplinas')::boolean, true) = false THEN
            FOR v_disc IN SELECT (value)::uuid FROM jsonb_array_elements_text(COALESCE(v_grant->'disciplinasIds', '[]'::jsonb))
            LOOP
                INSERT INTO public.instrutor_habilitacao_disciplinas
                    (tenant_id, habilitacao_id, instrutor_id, disciplina_id)
                VALUES
                    (v_tenant, v_hab_id, p_instrutor_id, v_disc);
            END LOOP;
        END IF;
    END LOOP;
END;
$$;

-- ============================================
-- FIM DA MIGRAÇÃO
-- ============================================
