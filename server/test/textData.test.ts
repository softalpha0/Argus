import { describe, expect, it } from 'vitest';
import { TextData, langCode, langName, scoreSentiment } from '../src/telegraph/textData.js';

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

describe('sentiment', () => {
  it('labels clear cases', () => {
    expect(scoreSentiment('I absolutely love this phone, the battery life is amazing!').sentiment).toBe('Positive');
    expect(scoreSentiment('Terrible experience, awful support.').sentiment).toBe('Negative');
    expect(scoreSentiment('The package arrived on Tuesday.')).toMatchObject({ sentiment: 'Neutral', score: 0 });
  });
  it('handles negation and "but"', () => {
    const neg = scoreSentiment('The service was not good at all.');
    expect(neg.sentiment).toBe('Negative');
    expect(neg.negative).toEqual(['not good']);
    expect(scoreSentiment('The food was great but the waiter was rude and slow.').sentiment).toBe('Mixed');
    expect(scoreSentiment('It looked bad at first, but honestly it is excellent and I love it.').sentiment).toBe('Positive');
  });
  it('keeps the score between -1 and 1', async () => {
    const r = await new TextData().sentiment({ text: 'best best best amazing wonderful fantastic!!!' });
    expect(r.body.score).toBeLessThanOrEqual(1);
    expect(r.body.sentiment).toBe('Positive');
  });
});
