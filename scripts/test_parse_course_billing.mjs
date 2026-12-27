import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { GoogleGenerativeAIAbortError } from '@google/generative-ai';

// Testa o handler real com provedor simulado, sem rede ou alteração de faturamento.
const transpile = rel => ts.transpileModule(readFileSync(new URL(rel, import.meta.url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const importCode = code => import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

const aiModels = await importCode(transpile('../server/aiModels.ts'));
globalThis.parseCourseAiModels = aiModels;
globalThis.parseCourseAbortError = GoogleGenerativeAIAbortError;

let modelErrors = new Map(); // nome do modelo -> erro a lançar
let modelConfigs = [];       // configs registrados a cada getGenerativeModel
let lastParts, calls = 0;
globalThis.parseCourseProvider = class {
    getGenerativeModel(config) {
        modelConfigs.push(config);
        return { generateContent: async (parts, requestOptions) => {
            assert.equal(requestOptions.timeout, 45000);
            lastParts = parts;
            calls++;
            const err = modelErrors.get(config.model);
            if (err) throw err;
            return { response: { text: () => JSON.stringify({ nomeCurso: 'Teste', tipoHoraMin: 50,
                disciplinas: [{ nomeDisciplina: 'Segurança', cargaHoras: '01:30', tipoDisciplina: 'Teórica' }] }) } };
        } };
    }
};
const source = readFileSync(new URL('../api/parse-course.ts', import.meta.url), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
const code = 'const GoogleGenerativeAI = globalThis.parseCourseProvider; const GoogleGenerativeAIAbortError = globalThis.parseCourseAbortError; const { AI_MODELS, PARSE_COURSE_FALLBACKS, isModelNotFoundError, discoverReplacementModel } = globalThis.parseCourseAiModels;\n' + compiled.replace(/^import .*;\r?\n/gm, '');
const { default: handler } = await importCode(code);
const invoke = async body => {
    const res = { setHeader() {}, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; return this; } };
    await handler({ method: 'POST', body }, res);
    return res;
};
const reset = (errors = new Map()) => { modelErrors = errors; modelConfigs = []; };
const erro404 = nome => Object.assign(new Error(`[404 Not Found] This model models/${nome} is no longer available.`), { status: 404 });
const listaModelos = nomes => ({ ok: true, json: async () => ({ models: nomes.map(n => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] })) }) });
let fetchStub = null;
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => fetchStub ? fetchStub(url, opts) : realFetch(url, opts);

const PRIMARY = aiModels.AI_MODELS.parseCourse;
const RESERVA = aiModels.PARSE_COURSE_FALLBACKS[0];
const oldKey = process.env.GEMINI_API_KEY;
const oldError = console.error;
const oldWarn = console.warn;
const oldLog = console.log;
try {
    process.env.GEMINI_API_KEY = 'fixture-not-a-real-key';
    console.error = () => {}; console.warn = () => {}; console.log = () => {};

    // --- créditos esgotados (402) seguem indo direto ao aviso, sem tentar reservas ---
    for (const error of [Object.assign(new Error('Créditos esgotados'), { status: 402 }), new Error('[402 Payment Required] Your prepayment credits are depleted.')]) {
        reset(new Map([[PRIMARY, error]]));
        const res = await invoke({ text: 'Matriz fictícia' });
        assert.equal(res.statusCode, 402);
        assert.equal(res.body.code, 'AI_CREDITS_DEPLETED');
        assert.match(res.body.error, /sem créditos/);
        assert.equal(res.body.details, undefined);
        assert.equal(modelConfigs.length, 1);
    }

    // --- erro diferente e timeout preservados ---
    reset(new Map([[PRIMARY, new Error('Falha diferente')]]));
    assert.equal((await invoke({ text: 'Matriz fictícia' })).statusCode, 500);
    reset(new Map([[PRIMARY, new GoogleGenerativeAIAbortError('Timeout simulado')]]));
    const timeout = await invoke({ text: 'Matriz fictícia' });
    assert.equal(timeout.statusCode, 504);
    assert.equal(timeout.body.code, 'AI_TIMEOUT');

    // --- sucesso com o modelo principal ---
    reset();
    const success = await invoke({ text: 'Matriz fictícia' });
    assert.equal(success.statusCode, 200);
    assert.equal(success.body.disciplinas[0].cargaHoras, 1.5);
    assert.equal(success.body.tipoHoraMin, 50);
    assert.equal(modelConfigs[0].model, PRIMARY);
    assert.equal(modelConfigs[0].generationConfig.responseMimeType, 'application/json');
    assert.equal(modelConfigs[0].generationConfig.thinkingConfig.thinkingLevel, 'minimal');
    const image = { data: 'fixture-base64', mimeType: 'image/png' };
    assert.equal((await invoke({ image })).statusCode, 200);
    assert.deepEqual(lastParts[1].inlineData, image);
    const before = calls;
    assert.equal((await invoke({})).statusCode, 400);
    assert.equal(calls, before);

    // --- modelo principal fora de linha: reserva assume na mesma chamada ---
    reset(new Map([[PRIMARY, erro404(PRIMARY)]]));
    const comReserva = await invoke({ text: 'Matriz fictícia' });
    assert.equal(comReserva.statusCode, 200);
    assert.equal(modelConfigs.length, 2);
    assert.equal(modelConfigs[1].model, RESERVA);

    // --- principal e reserva fora de linha: descobre modelo ativo na lista do Google ---
    reset(new Map([[PRIMARY, erro404(PRIMARY)], [RESERVA, erro404(RESERVA)]]));
    fetchStub = (url, opts) => {
        assert.match(String(url), /generativelanguage\.googleapis\.com\/v1beta\/models/);
        assert.equal(opts.headers['x-goog-api-key'], 'fixture-not-a-real-key');
        assert.ok(!String(url).includes('fixture-not-a-real-key'), 'chave não pode vazar na URL');
        return listaModelos(['gemini-2.5-flash', RESERVA, 'gemini-3-pro-preview', 'text-embedding-004']);
    };
    const descoberto = await invoke({ text: 'Matriz fictícia' });
    assert.equal(descoberto.statusCode, 200);
    assert.equal(modelConfigs.at(-1).model, 'gemini-2.5-flash');
    // thinkingLevel só existe na família Gemini 3; modelo antigo não recebe o campo.
    assert.equal(modelConfigs.at(-1).generationConfig.thinkingConfig, undefined);

    // --- nenhum modelo ativo encontrado: aviso claro (503), não erro genérico ---
    reset(new Map([[PRIMARY, erro404(PRIMARY)], [RESERVA, erro404(RESERVA)]]));
    fetchStub = () => listaModelos([]);
    const semModelo = await invoke({ text: 'Matriz fictícia' });
    assert.equal(semModelo.statusCode, 503);
    assert.equal(semModelo.body.code, 'AI_MODEL_UNAVAILABLE');
    assert.match(semModelo.body.error, /saiu de linha/);

    // --- modelo descoberto também fora de linha: 503 claro ---
    reset(new Map([[PRIMARY, erro404(PRIMARY)], [RESERVA, erro404(RESERVA)], ['gemini-2.5-flash', erro404('gemini-2.5-flash')]]));
    fetchStub = () => listaModelos(['gemini-2.5-flash']);
    assert.equal((await invoke({ text: 'Matriz fictícia' })).statusCode, 503);

    // --- helpers puros ---
    assert.ok(aiModels.isModelNotFoundError(erro404(PRIMARY)));
    assert.ok(aiModels.isModelNotFoundError(new Error('This model models/x is no longer available.')));
    assert.ok(!aiModels.isModelNotFoundError(Object.assign(new Error('Créditos'), { status: 402 })));
    fetchStub = () => listaModelos(['gemini-2.0-flash', 'gemini-flash-lite-latest', PRIMARY, 'gemini-3-pro']);
    assert.equal(await aiModels.discoverReplacementModel('chave', [PRIMARY]), 'gemini-flash-lite-latest');
    fetchStub = null;
} finally {
    console.error = oldError; console.warn = oldWarn; console.log = oldLog;
    globalThis.fetch = realFetch;
    if (oldKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = oldKey;
}
console.log('OK: modelo centralizado, reserva automático, autodescoberta via ListModels, avisos claros (402/504/503) e normalização preservados.');