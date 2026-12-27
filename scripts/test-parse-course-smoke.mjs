// Teste diário da Importação com IA: envia uma matriz fictícia ao endpoint e valida a resposta.
// Sucesso: registra OK no log e remove alerta antigo. Falha: registra FALHA e cria
// ALERTA_IMPORTACAO_IA.md na raiz do projeto (some sozinho quando o teste voltar a passar).
// Uso: node scripts/test-parse-course-smoke.mjs [url-do-endpoint]
import { appendFileSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const logDir = path.join(raiz, '.tmp');
const logPath = path.join(logDir, 'parse-course-smoke.log');
const alertaPath = path.join(raiz, 'ALERTA_IMPORTACAO_IA.md');
const url = process.argv[2] || process.env.PARSE_COURSE_URL || 'https://eduplanner-alpha.vercel.app/api/parse-course';
const texto = 'Matriz curricular do curso Excel Básico. Hora-aula: 50 minutos. Componentes: 1. Introdução ao Excel - 4 horas - Teórico; 2. Formatação de planilhas - 6 horas - Prático.';

const registrar = linha => {
    try {
        mkdirSync(logDir, { recursive: true });
        appendFileSync(logPath, linha + '\n');
    } catch { /* log não pode derrubar o teste */ }
};

try {
    const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: texto }),
        signal: AbortSignal.timeout(70000),
    });
    const json = await resp.json().catch(() => ({}));
    const ok = resp.status === 200
        && json.nomeCurso
        && Array.isArray(json.disciplinas)
        && json.disciplinas.length >= 2
        && json.disciplinas.every(d => d.nomeDisciplina && typeof d.cargaHoras === 'number');
    if (!ok) throw new Error(`HTTP ${resp.status}: ${JSON.stringify(json).slice(0, 400)}`);
    registrar(`${new Date().toISOString()} OK ${url} curso="${json.nomeCurso}" disciplinas=${json.disciplinas.length}`);
    if (existsSync(alertaPath)) unlinkSync(alertaPath);
    console.log(`OK: Importação com IA funcionando (${json.disciplinas.length} disciplinas interpretadas).`);
} catch (err) {
    const quando = new Date().toISOString();
    const msg = err?.message || String(err);
    registrar(`${quando} FALHA ${url}: ${msg}`);
    try {
        writeFileSync(alertaPath, [
            '# ALERTA: Importação com IA falhou',
            '',
            `- Quando: ${new Date().toLocaleString('pt-BR')}`,
            `- Endpoint: ${url}`,
            `- Erro: ${msg}`,
            '',
            'O teste diário automático não conseguiu importar uma matriz fictícia.',
            'Possíveis causas: modelo de IA descontinuado, sem créditos, ou endpoint fora do ar.',
            'Veja o histórico em .tmp/parse-course-smoke.log e avise o administrador.',
            'Este arquivo some sozinho quando o teste voltar a passar.',
            '',
        ].join('\n'));
    } catch { /* sem permissão de escrita: o log e o exit code ainda sinalizam */ }
    console.error(`FALHA: Importação com IA — ${msg}`);
    process.exitCode = 1;
}