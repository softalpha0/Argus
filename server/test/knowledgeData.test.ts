import { describe, expect, it } from 'vitest';
import { KnowledgeData, brief, rank, sentences, splitPage, terms } from '../src/telegraph/knowledgeData.js';

const page = (title: string, sections: [string, string][]) =>
  `<html><body><nav>Home Docs</nav><article><h1>${title}</h1>${sections.map(([h, t]) => `<h2>${h}</h2><p>${t}</p><pre>GET /api/x {"a":1}</pre>`).join('')}</article></body></html>`;

const VALIDATION = page('Miner Validation', [
  ['When it runs', 'Once the node has loaded your registration, it asks your miner up to 5 questions for each intent you declared. See Your Miner Id.'],
  ['The pass bar', 'A miner passes an intent when at least 3 of its graded answers score halfway from the known-bad to the known-good answer.'],
]);
const TOKEN = page('Tokenomics', [['The token', 'MACHINA is the native token of the Telegraph protocol and pays validators and miners their emissions.']]);

describe('parsing', () => {
  it('splits an article at its headings and drops code and link stubs', () => {
    const s = splitPage(VALIDATION, 'https://anjoman.ai/docs/miners/miner-validation');
    expect(s.map((x) => x.heading)).toEqual(['When it runs', 'The pass bar']);
    expect(s[0]!.text).not.toContain('GET /api');
    expect(sentences(s[0]!.text)).toEqual(['Once the node has loaded your registration, it asks your miner up to 5 questions for each intent you declared.']);
  });
  it('stems and drops stop words', () => {
    expect(terms('How are miners registered?')).toEqual(['miner', 'register']);
  });
  it('ranks the right section first', () => {
    const s = [...splitPage(VALIDATION, 'v'), ...splitPage(TOKEN, 't')];
    expect(rank(s, 'What is the native token?')[0]!.s.heading).toBe('The token');
  });
  it('keeps the brief to 80 characters', () => {
    expect(brief('A miner passes an intent when at least 3 of its graded answers score halfway from known-bad to known-good.').length).toBeLessThanOrEqual(80);
  });
});

describe('answers', () => {
  const docs = (u: string) =>
    u.endsWith('/docs/introduction')
      ? `<a href="/docs/miners/miner-validation">v</a><a href="/docs/protocol/tokenomics">t</a>${page('What is Telegraph', [['Intro', 'Telegraph is a network where miners answer intents and validators grade them every epoch for quality.']])}`
      : u.endsWith('miner-validation')
        ? VALIDATION
        : u.endsWith('tokenomics')
          ? TOKEN
          : null;
  const x = () =>
    new KnowledgeData({
      fetchFn: (async (url: string | URL) => {
        const u = String(url);
        if (u.includes('wikipedia.org/w/api.php')) return new Response(JSON.stringify({ query: { search: [{ title: 'Canberra' }] } }));
        if (u.includes('wikipedia.org/api/rest_v1')) return new Response(JSON.stringify({ extract: 'Canberra is the capital city of Australia. It is located in the Australian Capital Territory.', content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Canberra' } } }));
        const h = docs(u);
        return h ? new Response(h) : new Response('', { status: 404 });
      }) as typeof fetch,
    });
  it('quotes the docs for a Telegraph question', async () => {
    const r = await x().ask({ question: 'How many questions does validation ask a miner?' });
    expect(r.body).toMatchObject({ knowledge_topic: 'telegraph', sources: ['https://anjoman.ai/docs/miners/miner-validation'] });
    expect(r.body.answer).toContain('up to 5 questions');
  });
  it('answers a general question from Wikipedia', async () => {
    const r = await x().ask({ question: 'What is the capital of Australia?' });
    expect(r.body).toMatchObject({ knowledge_topic: 'general', sources: ['https://en.wikipedia.org/wiki/Canberra'] });
    expect(r.body.brief).toBe('Canberra is the capital city of Australia.');
  });
  it('needs a question', async () => {
    expect((await x().ask({})).status).toBe(400);
  });
});
