// Nomes de modelo Gemini centralizados por função.
// 2026-12-27: gemini-2.0-flash foi descontinuado. O substituto gemini-3.8-flash
// (recomendado pela mensagem de erro do Google) mostrou-se instável na prática:
// chamadas penduradas até estourar o limite da função (504) e sobrecarga (503).
// gemini-3.5-flash-lite é o modelo verificado em produção nesta data (texto e imagem).
export const AI_MODELS = {
    parseCourse: 'gemini-3.5-flash-lite',
    generateSchedule: 'gemini-3.5-flash-lite',
    audit: 'gemini-3.5-flash-lite',
    debugGemini: 'gemini-3.5-flash-lite',
} as const;

export function isModelNotFoundError(err: any): boolean {
    const msg = String(err?.message || '');
    return err?.status === 404
        || /\[404[^\]]*\]/i.test(msg)
        || /no longer available|is not found for API version|model.*not found/i.test(msg);
}

// Sobrecarga passageira do Google (503 "high demand" / 429 quota): vale tentar de novo.
export function isOverloadError(err: any): boolean {
    const msg = String(err?.message || '');
    return err?.status === 503
        || err?.status === 429
        || /\[503[^\]]*\]|\[429[^\]]*\]|high demand|Resource has been exhausted/i.test(msg);
}

// Consulta os modelos ativos do Google e escolhe um substituto adequado quando
// todos os nomes configurados saem de linha. A chave vai no cabeçalho, nunca na URL.
export async function discoverReplacementModel(apiKey: string, exclude: string[]): Promise<string | null> {
    const resp = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', {
        headers: { 'x-goog-api-key': apiKey },
        signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok) throw new Error(`ListModels respondeu HTTP ${resp.status}`);
    const data: any = await resp.json();
    const candidates = (data.models || [])
        .filter((m: any) => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map((m: any) => String(m.name || '').replace(/^models\//, ''))
        .filter((name: string) => name && !exclude.includes(name))
        .filter((name: string) => /^gemini-/i.test(name) && !/(embedding|aqa|imagen|veo|computer-use)/i.test(name));
    if (candidates.length === 0) return null;
    const score = (name: string): number => {
        let s = 0;
        if (/flash-lite/i.test(name)) s += 40;
        else if (/flash/i.test(name)) s += 30;
        else if (/pro/i.test(name)) s += 10;
        const v = name.match(/gemini-(\d+(?:\.\d+)?)/i);
        // Aliases sem versão (ex.: gemini-flash-lite-latest) acompanham o estável mais recente.
        s += v ? parseFloat(v[1]) * 2 : 8;
        if (/preview|exp\b|experimental/i.test(name)) s -= 6;
        return s;
    };
    candidates.sort((a: string, b: string) => score(b) - score(a) || a.localeCompare(b));
    return candidates[0];
}