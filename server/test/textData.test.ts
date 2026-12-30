import { describe, expect, it } from 'vitest';
import { TextData, langCode, langName } from '../src/telegraph/textData.js';

const fake = (h: (url: string) => unknown) =>
  (async (url: string | URL) => {
    const out = h(String(url));
    if (out === undefined) return new Response('{}', { status: 404 });
    return new Response(JSON.stringify(out), { status: 200 });
  }) as typeof fetch;

describe('languages', () => {
  it('reads names and codes', () => {
    expect(langCode('French')).toBe('fr');
    expect(langCode('Brazilian Portuguese')).toBe('pt-BR');
    expect(langCode('Simplified Chinese')).toBe('zh-CN');
    expect(langCode('ja')).toBe('ja');
    expect(langCode('Klingon')).toBeNull();
    expect(langName('de')).toBe('German');
  });
});

describe('translation', () => {
  it('uses MyMemory when it has a good match', async () => {
    const x = new TextData({ fetchFn: fake((u) => (u.includes('mymemory') ? { responseStatus: 200, responseData: { translatedText: "Il fait beau aujourd'hui", match: 0.9, detectedLanguage: 'en-GB' } } : undefined)) });
    const r = await x.translate({ text: 'The weather is lovely today', target_language: 'French' });
    expect(r.body).toMatchObject({ translation: "Il fait beau aujourd'hui", target_language: 'French', source_language: 'English', brief: "Il fait beau aujourd'hui" });
  });
  it('falls back to Google Translate when MyMemory is out of quota', async () => {
    const x = new TextData({
      fetchFn: fake((u) =>
        u.includes('mymemory')
          ? { responseStatus: 403, responseData: { translatedText: 'MYMEMORY WARNING: YOU USED ALL AVAILABLE FREE TRANSLATIONS' } }
          : u.includes('translate.googleapis.com')
            ? [[['金曜日までに請求書を送ってください。', 'Please send the invoice by Friday.']], null, 'en']
            : undefined,
      ),
    });
    const r = await x.translate({ text: 'Please send the invoice by Friday.', target_language: 'Japanese' });
    expect(r.body).toMatchObject({ translation: '金曜日までに請求書を送ってください。', source_language: 'English', target_language: 'Japanese' });
  });
  it('refuses an unknown language and a missing text', async () => {
    const x = new TextData({ fetchFn: fake(() => undefined) });
    expect((await x.translate({ text: 'Hello', target_language: 'Klingon' })).status).toBe(422);
    expect((await x.translate({ target_language: 'fr' })).status).toBe(400);
  });
});
