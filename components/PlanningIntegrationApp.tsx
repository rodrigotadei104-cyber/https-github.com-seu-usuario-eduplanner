import React, { useEffect, useState } from 'react';
import { supabase } from '../lib/supabase';
import type { Session } from '@supabase/supabase-js';

const field = 'mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-700';
const primary = 'rounded-lg bg-teal-700 px-5 py-3 font-semibold text-white hover:bg-teal-800 focus:outline-none focus:ring-2 focus:ring-teal-700 focus:ring-offset-2 disabled:opacity-50';
const secondary = 'rounded-lg border border-slate-300 bg-white px-4 py-2 font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const dateLabel = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
const hours = (minutes: number, hourLength: number) => (minutes / hourLength).toLocaleString('pt-BR', { maximumFractionDigits: 3 });
async function request(data: unknown) {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) throw new Error('Entre no EduPlanner para continuar.');
    const response = await fetch('/api/planejamento', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}` }, body: JSON.stringify(data) });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.message || 'Não foi possível concluir. Tente atualizar a consulta.'), { status: response.status });
    return result;
}
export function ProposalReview({ proposal, busy, uncertain, onConfirm, onRefresh }: {
    proposal: any; busy: boolean; uncertain: boolean; onConfirm: () => void; onRefresh: () => void;
}) {
    const created = proposal.status === 'created';
    return <div className="space-y-6">
        <section className="rounded-2xl border border-slate-200 bg-white p-6">
            <div className="flex flex-wrap items-start justify-between gap-3"><div><p className="text-sm font-semibold text-teal-800">{created ? 'Criação concluída' : 'Revisão do cronograma'}</p>
                <h1 className="mt-1 text-2xl font-bold tracking-tight">{proposal.curso}</h1><p className="mt-2 text-slate-600">Turma {proposal.numero} · {proposal.sala}</p></div>
                <span className="rounded-full bg-slate-100 px-3 py-1 text-sm font-semibold">{created ? 'Criada' : proposal.status === 'expired' ? 'Expirada' : proposal.missingMinutes ? 'Carga incompleta' : 'Aguardando sua confirmação'}</span></div>
            <p className="mt-5 text-lg"><strong>{hours(proposal.allocatedMinutes, proposal.minutesPerHour)}</strong> de {hours(proposal.requiredMinutes, proposal.minutesPerHour)} horas-aula distribuídas <span className="text-sm text-slate-500">· hora-aula de {proposal.minutesPerHour} minutos</span></p>
            {proposal.aulas.length > 0 && <p className="mt-2 text-sm text-slate-600">Início sugerido: {dateLabel(proposal.aulas[0].data)} · {proposal.missingMinutes ? 'Última data encontrada' : 'Término previsto'}: {dateLabel(proposal.aulas.at(-1).data)}</p>}
            {proposal.missingMinutes > 0 && <p className="mt-4 rounded-lg bg-amber-50 p-3 text-amber-900">Faltam {hours(proposal.missingMinutes, proposal.minutesPerHour)} horas-aula. Peça no chat uma nova proposta com mais disponibilidade.</p>}
            {created && <p role="status" className="mt-4 rounded-lg bg-teal-50 p-4 text-teal-900">Turma e {proposal.result.count} aulas criadas juntas. Identificador da turma: <span className="break-all font-mono text-sm">{proposal.result.turmaId}</span>. Você pode voltar ao chat e pedir para consultar o resultado.</p>}
        </section>
        <section className="rounded-2xl border border-slate-200 bg-white p-6"><h2 className="text-lg font-bold">Distribuição entre os instrutores</h2>
            <ul className="mt-4 grid gap-3 sm:grid-cols-2">{proposal.instrutores.map((i: any) => <li key={i.instrutorId} className="rounded-xl border border-slate-200 p-4"><p className="font-semibold">{i.nome}</p>
                <p className="mt-1 text-teal-800">{hours(i.minutes, proposal.minutesPerHour)} horas-aula</p><p className="mt-2 text-xs text-slate-500">{i.referencia.origem}</p>
                <ul className="mt-2 text-sm text-slate-600">{i.referencia.janelas.map((w: any, n: number) => <li key={n}>{['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'][w.dia]} · {w.inicio}–{w.fim}</li>)}</ul></li>)}</ul>
            <p className="mt-3 text-sm text-slate-500">A carga é o total do curso. A divisão pode variar conforme a disponibilidade e as disciplinas permitidas.</p></section>
        <section className="rounded-2xl border border-slate-200 bg-white p-6"><h2 className="text-lg font-bold">Instrutores permitidos por disciplina</h2>
            <dl className="mt-4 space-y-3">{proposal.disciplinas.map((d: any) => <div key={d.id} className="border-b border-slate-100 pb-3"><dt className="font-semibold">{d.nome} · {d.cargaHoras}h</dt><dd className="mt-1 text-sm text-slate-600">{d.permitidos.map((i: any) => i.nome).join(', ')}</dd></div>)}</dl></section>
        <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white"><div className="px-6 pt-6"><h2 className="text-lg font-bold">Aulas desta proposta</h2><p className="mt-1 text-sm text-slate-500">Para ajustar uma data, um horário ou um instrutor, peça uma nova proposta no chat.</p></div>
            <div className="mt-4 overflow-x-auto"><table className="w-full text-left text-sm"><caption className="sr-only">Datas, horários, disciplinas e instrutores das aulas</caption><thead className="bg-slate-50 text-slate-600"><tr>{['Data', 'Horário', 'Disciplina', 'Instrutor'].map(h => <th key={h} scope="col" className="px-6 py-3 font-semibold">{h}</th>)}</tr></thead>
                <tbody className="divide-y divide-slate-100">{proposal.aulas.map((a: any, n: number) => <tr key={n}><td className="whitespace-nowrap px-6 py-3">{dateLabel(a.data)}</td><td className="whitespace-nowrap px-6 py-3 tabular-nums">{a.inicio}–{a.fim}</td><td className="px-6 py-3">{a.disciplina}</td><td className="px-6 py-3">{a.instrutor}</td></tr>)}</tbody></table></div></section>
        <section className="rounded-2xl border border-slate-200 bg-white p-6"><h2 className="text-lg font-bold">Restrições consideradas</h2>
            <p className="mt-2 text-sm text-slate-600">Busca de {dateLabel(proposal.periodoBusca.de)} até {dateLabel(proposal.periodoBusca.ate)}.</p>
            {proposal.datasExcluidas.length > 0 && <p className="mt-2 text-sm text-slate-600">Datas excluídas: {proposal.datasExcluidas.map(dateLabel).join('; ')}.</p>}
            {!created && <><p className="mt-3 text-sm text-slate-600">A proposta não reserva horários. Ao confirmar, o EduPlanner confere novamente as agendas e cria a turma com todas as aulas em uma única operação.</p>
                {proposal.status === 'expired' && <p className="mt-3 text-amber-900">Esta proposta expirou. Peça uma nova no chat antes de criar.</p>}
                <div className="mt-5 flex flex-wrap gap-3">{proposal.canCreate && !uncertain && <button type="button" disabled={busy} className={primary} onClick={onConfirm}>{busy ? 'Conferindo e criando…' : `Confirmar criação da turma ${proposal.numero}`}</button>}
                    <button type="button" disabled={busy} className={secondary} onClick={onRefresh}>{uncertain ? 'Verificar criação' : 'Atualizar consulta'}</button></div>
                {!proposal.canCreate && proposal.status === 'pending' && !proposal.missingMinutes && <p className="mt-3 text-sm text-slate-500">A criação exige permissão de administrador ou editor.</p>}
            </>}
            <p className="mt-4 break-all text-xs text-slate-400">Proposta {proposal.id} · versão {proposal.version.slice(0, 12)}</p></section>
    </div>;
}
export default function PlanningIntegrationApp() {
    const params = new URLSearchParams(window.location.search), authorization = params.get('authorization'), proposalId = params.get('proposal');
    const [session, setSession] = useState<Session | null>(null), [authLoaded, setAuthLoaded] = useState(false);
    const [email, setEmail] = useState(''), [password, setPassword] = useState(''), [busy, setBusy] = useState(false);
    const [data, setData] = useState<any>(null), [error, setError] = useState(''), [uncertain, setUncertain] = useState(false);
    useEffect(() => {
        document.title = 'Revisar planejamento · EduPlanner';
        const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, current) => { setSession(current); setAuthLoaded(true); });
        supabase.auth.getSession().then(({ data }) => { setSession(data.session); setAuthLoaded(true); }).catch(() => { setError('Não foi possível conferir seu login. Entre novamente.'); setAuthLoaded(true); });
        return () => subscription.unsubscribe();
    }, []);
    useEffect(() => {
        let cancelled = false; setData(null); setError(''); setUncertain(false);
        if (session) {
            setBusy(true);
            request(authorization ? { action: 'authorization', id: authorization } : proposalId ? { action: 'proposal', id: proposalId } : { action: 'connections' })
                .then(result => { if (!cancelled) setData(result); }).catch(e => { if (!cancelled) setError(e.message); })
                .finally(() => { if (!cancelled) setBusy(false); });
        }
        return () => { cancelled = true; };
    }, [session?.user.id, authorization, proposalId]);
    async function login(e: React.FormEvent) {
        e.preventDefault(); setBusy(true); setError('');
        try { const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password }); if (error) throw new Error('Não foi possível entrar. Confira seu e-mail e senha.'); setPassword(''); }
        catch (e: any) { setError(e.message); } finally { setBusy(false); }
    }
    async function decide(approve: boolean) {
        setBusy(true); setError('');
        try { const result = await request({ action: 'decideAuthorization', id: authorization, version: data.version, approve });
            const target = new URL(result.redirectTo); if (target.protocol !== 'https:' || target.origin !== data.redirectOrigin) throw new Error('Retorno da conexão inválido.');
            window.location.assign(target.toString());
        } catch (e: any) { setError(e.message); setBusy(false); }
    }
    async function refresh() {
        setBusy(true); setError('');
        try { setData(await request({ action: 'proposal', id: proposalId })); setUncertain(false); }
        catch (e: any) { setError(e.message); } finally { setBusy(false); }
    }
    async function confirm() {
        setBusy(true); setError('');
        try { await request({ action: 'confirmProposal', id: proposalId, version: data.version }); await refresh(); }
        catch (e: any) { const unknown = !e.status || e.status >= 500; setUncertain(unknown);
            setError(unknown ? `${e.message} Use “Verificar criação” para conferir o resultado antes de tentar novamente.` : e.message); }
        finally { setBusy(false); }
    }
    async function revoke(id: string) {
        setBusy(true); setError('');
        try { await request({ action: 'revokeConnection', id }); setData(await request({ action: 'connections' })); }
        catch (e: any) { setError(e.message); } finally { setBusy(false); }
    }
    return <main className="h-screen overflow-y-auto bg-slate-50 px-4 py-8 text-slate-900 sm:py-12"><div className="mx-auto max-w-5xl">
        <header className="mb-8 flex flex-wrap items-center justify-between gap-4"><a href="/" className="text-xl font-bold tracking-tight text-teal-800">EduPlanner</a>
            {session && <div className="flex flex-wrap items-center gap-3 text-sm text-slate-600"><span>{session.user.email}</span><a href="/integracoes/planejamento" className="underline underline-offset-4">Minhas conexões</a></div>}</header>
        {error && <div role="alert" className="mb-6 rounded-xl border border-amber-200 bg-amber-50 p-4 text-amber-950">{error}</div>}
        {!authLoaded ? <p role="status">Conferindo seu login…</p> : !session ? <form onSubmit={login} className="mx-auto max-w-md rounded-2xl border border-slate-200 bg-white p-6"><h1 className="text-2xl font-bold">Entre no EduPlanner</h1><p className="mt-2 text-sm text-slate-600">Use sua conta para revisar esta solicitação.</p>
            <label className="mt-5 block text-sm font-medium">E-mail<input type="email" autoComplete="username" required className={field} value={email} onChange={e => setEmail(e.target.value)} disabled={busy}/></label>
            <label className="mt-4 block text-sm font-medium">Senha<input type="password" autoComplete="current-password" required className={field} value={password} onChange={e => setPassword(e.target.value)} disabled={busy}/></label>
            <button className={`${primary} mt-6 w-full`} disabled={busy}>{busy ? 'Entrando…' : 'Entrar para revisar'}</button></form>
        : !data ? <p role="status">{busy ? 'Carregando solicitação…' : 'Não foi possível carregar a solicitação.'}</p>
        : authorization ? <section className="mx-auto max-w-xl rounded-2xl border border-slate-200 bg-white p-6"><p className="text-sm font-semibold text-teal-800">Nova conexão</p><h1 className="mt-2 text-2xl font-bold">Conectar {data.clientName} ao EduPlanner?</h1>
            <p className="mt-4 text-slate-600">A conexão usará as permissões da sua conta nesta unidade.</p><ul className="mt-4 list-inside list-disc space-y-2 text-slate-700">{data.scopes.includes('planning:read') && <li>Consultar cursos, disciplinas, instrutores e suas propostas.</li>}{data.scopes.includes('planning:propose') && <li>Consultar agendas e preparar cronogramas para sua revisão.</li>}</ul>
            <p className="mt-4 text-sm text-slate-600">A criação de turma e aulas exige sua confirmação na página da proposta. Você poderá revogar a conexão a qualquer momento.</p><p className="mt-3 text-xs text-slate-500">Retorno autorizado: {data.redirectOrigin}</p>
            <div className="mt-6 flex flex-wrap gap-3"><button className={primary} disabled={busy} onClick={() => decide(true)}>Autorizar conexão</button><button className={secondary} disabled={busy} onClick={() => decide(false)}>Recusar</button></div></section>
        : proposalId ? <ProposalReview proposal={data} busy={busy} uncertain={uncertain} onConfirm={confirm} onRefresh={refresh}/>
        : <section className="rounded-2xl border border-slate-200 bg-white p-6"><h1 className="text-2xl font-bold">Minhas conexões de planejamento</h1><p className="mt-2 text-sm text-slate-600">Revogar interrompe o acesso pelo cliente de IA. As turmas já criadas permanecem na agenda.</p>
            {!data.length ? <p className="mt-5 text-slate-500">Nenhuma conexão autorizada.</p> : <ul className="mt-5 divide-y divide-slate-100">{data.map((g: any) => <li key={g.id} className="flex flex-wrap items-center justify-between gap-3 py-4"><div><p className="font-semibold">{g.name}</p><p className="text-sm text-slate-500">{g.revoked_at ? 'Revogada' : 'Ativa'}</p></div>{!g.revoked_at && <button className={secondary} disabled={busy} onClick={() => revoke(g.id)}>Revogar conexão</button>}</li>)}</ul>}</section>}
    </div></main>;
}
