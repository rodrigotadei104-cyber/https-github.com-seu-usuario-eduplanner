import React, { useState, useEffect, useMemo } from 'react';
import { CatalogoCurso, DisciplinaCurso, HabilitacaoCursoInput } from '../types';
import { catalogoService } from '../services/catalogo.service';
import { habilitacaoService } from '../services/habilitacao.service';
import { useSchedule } from '../context/ScheduleContext';

interface CursoGrant {
    checked: boolean;
    todas: boolean;
    disciplinas: Set<string>;
}

const emptyGrant = (): CursoGrant => ({ checked: false, todas: true, disciplinas: new Set() });

export const HabilitacoesView: React.FC = () => {
    const { userProfile, instrutores, myInstrutorId } = useSchedule();
    const canManage = userProfile.role === 'admin' || userProfile.role === 'editor';

    const [selectedInstrutorId, setSelectedInstrutorId] = useState<string>('');
    const [cursos, setCursos] = useState<CatalogoCurso[]>([]);
    const [disciplinasPorCurso, setDisciplinasPorCurso] = useState<Record<string, DisciplinaCurso[]>>({});
    const [grants, setGrants] = useState<Record<string, CursoGrant>>({});
    const [loading, setLoading] = useState(true);
    const [loadingHab, setLoadingHab] = useState(false);
    const [saving, setSaving] = useState(false);
    const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null);
    const [expandedCursoId, setExpandedCursoId] = useState<string | null>(null);
    const [searchQuery, setSearchQuery] = useState('');

    // Gestor escolhe qualquer instrutor; instrutor vinculado fica travado em si.
    const effectiveInstrutorId = canManage ? selectedInstrutorId : (myInstrutorId ?? '');
    const instrutorAtual = instrutores.find(i => i.id === effectiveInstrutorId);

    useEffect(() => {
        if (canManage && !selectedInstrutorId && instrutores.length > 0) {
            setSelectedInstrutorId(instrutores[0].id);
        }
    }, [canManage, instrutores, selectedInstrutorId]);

    useEffect(() => {
        (async () => {
            setLoading(true);
            try {
                setCursos(await catalogoService.getCursos());
            } catch (err) {
                console.error('Erro ao carregar cursos:', err);
            } finally {
                setLoading(false);
            }
        })();
    }, []);

    useEffect(() => {
        if (!effectiveInstrutorId) {
            setGrants({});
            return;
        }
        (async () => {
            setLoadingHab(true);
            setFeedback(null);
            try {
                const habs = await habilitacaoService.listByInstrutor(effectiveInstrutorId);
                const next: Record<string, CursoGrant> = {};
                habs.forEach(h => {
                    next[h.cursoId] = {
                        checked: true,
                        todas: h.todasDisciplinas,
                        disciplinas: new Set(h.disciplinasIds)
                    };
                });
                setGrants(next);
            } catch (err) {
                console.error('Erro ao carregar habilitações:', err);
                setFeedback({ type: 'error', msg: 'Não foi possível carregar as habilitações.' });
            } finally {
                setLoadingHab(false);
            }
        })();
    }, [effectiveInstrutorId]);

    const carregarDisciplinas = async (cursoId: string) => {
        if (disciplinasPorCurso[cursoId]) return;
        try {
            const discs = await catalogoService.getDisciplinasPorCurso(cursoId);
            setDisciplinasPorCurso(prev => ({ ...prev, [cursoId]: discs }));
        } catch (err) {
            console.error('Erro ao carregar disciplinas:', err);
        }
    };

    const toggleCurso = (cursoId: string) => {
        setFeedback(null);
        const atual = grants[cursoId] || emptyGrant();
        if (!atual.checked) carregarDisciplinas(cursoId);
        setGrants(prev => {
            const a = prev[cursoId] || emptyGrant();
            return {
                ...prev,
                [cursoId]: a.checked ? emptyGrant() : { checked: true, todas: true, disciplinas: new Set() }
            };
        });
    };

    const toggleExpand = (cursoId: string) => {
        setExpandedCursoId(prev => prev === cursoId ? null : cursoId);
        carregarDisciplinas(cursoId);
    };

    const marcarCursoInteiro = (cursoId: string) => {
        setFeedback(null);
        setGrants(prev => ({
            ...prev,
            [cursoId]: { checked: true, todas: true, disciplinas: new Set() }
        }));
    };

    const toggleDisciplina = (cursoId: string, disciplinaId: string) => {
        setFeedback(null);
        const discs = disciplinasPorCurso[cursoId] || [];
        setGrants(prev => {
            const atual = prev[cursoId] || emptyGrant();
            let set: Set<string>;
            if (atual.todas) {
                // Curso inteiro -> subconjunto: começa com todas e remove a clicada.
                set = new Set(discs.map(d => d.id));
                set.delete(disciplinaId);
            } else {
                set = new Set(atual.disciplinas);
                if (set.has(disciplinaId)) set.delete(disciplinaId);
                else set.add(disciplinaId);
            }
            return { ...prev, [cursoId]: { checked: true, todas: false, disciplinas: set } };
        });
    };

    const cursosFiltrados = useMemo(() => {
        const q = searchQuery.trim().toLowerCase();
        if (!q) return cursos;
        return cursos.filter(c => c.nomeCurso.toLowerCase().includes(q));
    }, [cursos, searchQuery]);

    const totalMarcados = useMemo(
        () => Object.values(grants).filter(g => g.checked).length,
        [grants]
    );

    const salvar = async () => {
        if (!effectiveInstrutorId) return;
        setSaving(true);
        setFeedback(null);
        const payload: HabilitacaoCursoInput[] = Object.entries(grants)
            .filter(([, g]) => g.checked)
            .map(([cursoId, g]) => ({
                cursoId,
                todasDisciplinas: g.todas,
                disciplinasIds: g.todas ? [] : Array.from(g.disciplinas)
            }));
        const result = await habilitacaoService.saveForInstrutor(effectiveInstrutorId, payload);
        setSaving(false);
        if (result.success) {
            setFeedback({ type: 'success', msg: 'Habilitações salvas.' });
        } else {
            setFeedback({ type: 'error', msg: result.error || 'Falha ao salvar.' });
        }
    };

    // Login sem vínculo e sem papel de gestor: nada a editar.
    if (!canManage && !myInstrutorId) {
        return (
            <div className="flex flex-col h-full bg-slate-50 dark:bg-slate-900 items-center justify-center p-8 text-center">
                <h1 className="text-lg font-black text-gray-700 dark:text-white uppercase tracking-tighter">Habilitações</h1>
                <p className="text-sm text-gray-500 dark:text-gray-400 mt-3 max-w-md">
                    Seu login ainda não está vinculado a um instrutor do cadastro.
                    Peça ao administrador para vincular sua conta ao seu nome de instrutor
                    em <strong>Cadastros Rápidos</strong>. Depois disso, você poderá marcar
                    aqui os cursos e disciplinas que pode lecionar.
                </p>
            </div>
        );
    }

    return (
        <div className="flex flex-col h-full bg-slate-50 overflow-hidden dark:bg-slate-900">
            {/* Header */}
            <header className="px-6 py-4 flex flex-col sm:flex-row items-center justify-between gap-4 border-b border-gray-200 bg-white dark:bg-slate-800 dark:border-slate-700">
                <div>
                    <h1 className="text-xl font-black text-gray-800 dark:text-white uppercase tracking-tighter border-b-2 border-blue-600 inline-block">
                        Habilitações de Instrutores
                    </h1>
                    <p className="text-sm text-gray-500 dark:text-gray-400 mt-1">
                        Marque o que cada instrutor pode lecionar. Registro informativo — não bloqueia aulas nem cursos.
                    </p>
                </div>
                {canManage ? (
                    <div className="flex items-center gap-2">
                        <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Instrutor</span>
                        <select
                            value={selectedInstrutorId}
                            onChange={e => { setSelectedInstrutorId(e.target.value); setExpandedCursoId(null); }}
                            className="bg-slate-50 dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-lg px-3 py-2 text-sm font-bold text-gray-700 dark:text-white outline-none min-w-[220px]"
                        >
                            {instrutores.length === 0 && <option value="">Nenhum instrutor</option>}
                            {instrutores.map(i => (
                                <option key={i.id} value={i.id}>{i.nome}</option>
                            ))}
                        </select>
                    </div>
                ) : (
                    <div className="px-3 py-2 rounded-lg bg-blue-50 dark:bg-slate-900 border border-blue-100 dark:border-slate-700">
                        <span className="text-[9px] font-black text-blue-600 uppercase tracking-widest block">Editando como</span>
                        <span className="text-sm font-bold text-gray-700 dark:text-white">{instrutorAtual?.nome || userProfile.name}</span>
                    </div>
                )}
            </header>

            {/* Search toolbar */}
            <div className="px-6 py-3 bg-white dark:bg-slate-800 border-b border-gray-100 dark:border-slate-700 flex items-center gap-3">
                <div className="flex items-center gap-2 flex-1 max-w-sm bg-slate-50 dark:bg-slate-900 border border-gray-200 dark:border-slate-700 rounded-lg px-3 py-2">
                    <span className="text-[9px] font-black text-gray-400 uppercase tracking-widest">Busca</span>
                    <input
                        type="text"
                        placeholder="Nome do curso..."
                        value={searchQuery}
                        onChange={e => setSearchQuery(e.target.value)}
                        className="flex-1 bg-transparent text-sm outline-none dark:text-white placeholder-slate-400 font-bold"
                    />
                    {searchQuery && (
                        <button onClick={() => setSearchQuery('')} className="text-[10px] font-black text-rose-500 hover:text-rose-700">LIMPAR</button>
                    )}
                </div>
                <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">
                    {totalMarcados} curso(s) marcado(s)
                </span>
            </div>

            {/* Lista de cursos */}
            <div className="flex-1 overflow-y-auto px-6 py-4 space-y-2">
                {loading || loadingHab ? (
                    <p className="text-sm text-gray-400 font-bold py-8 text-center">Carregando...</p>
                ) : cursosFiltrados.length === 0 ? (
                    <p className="text-sm text-gray-400 font-bold py-8 text-center">
                        Nenhum curso no catálogo. Cadastre cursos em <strong>Catálogo Base</strong>.
                    </p>
                ) : (
                    cursosFiltrados.map(curso => {
                        const g = grants[curso.id] || emptyGrant();
                        const discs = disciplinasPorCurso[curso.id] || [];
                        const expanded = expandedCursoId === curso.id;
                        const resumo = !g.checked
                            ? 'Não habilitado'
                            : g.todas
                                ? 'Curso inteiro'
                                : `${g.disciplinas.size} de ${discs.length || '?'} disciplina(s)`;
                        return (
                            <div key={curso.id} className="bg-white dark:bg-slate-800 border border-gray-200 dark:border-slate-700 rounded-xl overflow-hidden">
                                <div className="flex items-center gap-3 px-4 py-3">
                                    <input
                                        type="checkbox"
                                        checked={g.checked}
                                        onChange={() => toggleCurso(curso.id)}
                                        className="w-5 h-5 accent-blue-600 cursor-pointer"
                                        title="Habilitar este curso"
                                    />
                                    <div className="flex-1 min-w-0">
                                        <p className="text-sm font-bold text-gray-800 dark:text-white truncate">{curso.nomeCurso}</p>
                                        <p className="text-[11px] text-gray-400 font-bold uppercase tracking-widest">{resumo}</p>
                                    </div>
                                    {g.checked && (
                                        <>
                                            {!g.todas && (
                                                <button
                                                    onClick={() => marcarCursoInteiro(curso.id)}
                                                    className="text-[10px] font-black text-blue-600 hover:text-blue-700 uppercase tracking-widest px-2 py-1"
                                                    title="Habilitar todas as disciplinas"
                                                >
                                                    Curso inteiro
                                                </button>
                                            )}
                                            <button
                                                onClick={() => toggleExpand(curso.id)}
                                                className="text-[10px] font-black text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 uppercase tracking-widest px-2 py-1 border border-gray-200 dark:border-slate-700 rounded-lg"
                                            >
                                                {expanded ? 'Recolher' : 'Disciplinas'}
                                            </button>
                                        </>
                                    )}
                                </div>
                                {g.checked && expanded && (
                                    <div className="border-t border-gray-100 dark:border-slate-700 px-4 py-3 bg-slate-50 dark:bg-slate-900">
                                        {discs.length === 0 ? (
                                            <p className="text-[12px] text-gray-400 font-bold">Este curso não tem disciplinas cadastradas.</p>
                                        ) : (
                                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1">
                                                {discs.map(d => {
                                                    const marcada = g.todas || g.disciplinas.has(d.id);
                                                    return (
                                                        <label key={d.id} className="flex items-center gap-2 px-2 py-1.5 rounded-lg hover:bg-white dark:hover:bg-slate-800 cursor-pointer">
                                                            <input
                                                                type="checkbox"
                                                                checked={marcada}
                                                                onChange={() => toggleDisciplina(curso.id, d.id)}
                                                                className="w-4 h-4 accent-blue-600 cursor-pointer"
                                                            />
                                                            <span className="text-[13px] font-medium text-gray-700 dark:text-gray-200 truncate">{d.nomeDisciplina}</span>
                                                        </label>
                                                    );
                                                })}
                                            </div>
                                        )}
                                    </div>
                                )}
                            </div>
                        );
                    })
                )}
            </div>

            {/* Footer salvar */}
            <div className="px-6 py-4 border-t border-gray-200 dark:border-slate-700 bg-white dark:bg-slate-800 flex items-center justify-between gap-4">
                <div className="flex-1 min-w-0">
                    {feedback && (
                        <p className={`text-sm font-bold truncate ${feedback.type === 'success' ? 'text-emerald-600' : 'text-rose-600'}`}>
                            {feedback.msg}
                        </p>
                    )}
                </div>
                <button
                    onClick={salvar}
                    disabled={saving || !effectiveInstrutorId}
                    className={`px-6 py-2 rounded-lg text-[10px] font-black uppercase tracking-widest shadow-sm transition ${
                        saving || !effectiveInstrutorId
                            ? 'bg-gray-200 text-gray-400 cursor-not-allowed dark:bg-slate-800'
                            : 'bg-blue-600 hover:bg-blue-700 text-white'
                    }`}
                >
                    {saving ? 'Salvando...' : 'Salvar habilitações'}
                </button>
            </div>
        </div>
    );
};
