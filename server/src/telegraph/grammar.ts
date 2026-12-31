/**
 * GRAMMAR_SPELL_CHECK_GENERAL: spelling and grammar errors in an English text, each with its correction, plus the
 * corrected text. The checking runs on Argus's own server with Harper (harper.js, Apache-2.0,
 * github.com/automattic/harper), an offline rule-based checker; no text is sent to any outside service. A few narrow
 * rules of Argus's own cover agreement errors Harper can miss, and each correction names which checker found it.
 *
 * The text can come as a field or inside a plain-English question ("Check the spelling in: 'Their going home.'").
 * British, American, Australian, Canadian and Indian English are supported; when the question names none, the text
 * is checked as both American and British English and the reading with fewer errors is used, so "colour" is never
 * called a misspelling of "color" when the writer is using British spelling. Text that is not English is refused.
 */
import type { FastifyInstance } from 'fastify';
import type { Logger } from 'pino';
import { fail, loadYamls, pick, plainRouter, serveYamls, unquote, utcStamp, type Query, type Result } from './plainRoutes.js';

export const GRAMMAR_YAMLS = ['miner-grammar.yaml'] as const;
export const loadGrammarYamls = (dir: string) => loadYamls(dir, GRAMMAR_YAMLS);

/** The harper.js version in package.json (a test keeps the two in step). */
export const HARPER_VERSION = '3.2.0';
export const MAX_TEXT = 6000;

export type DialectName = 'American' | 'British' | 'Australian' | 'Canadian' | 'Indian';

export interface LintHit {
  /** Offsets in Unicode code points, as Harper reports them. */
  start: number;
  end: number;
  kind: string;
  message: string;
  suggestions: { kind: 'replace' | 'remove' | 'insert'; text: string }[];
  by: 'Harper' | 'Argus';
  /** An Argus rule whose correction replaces a Harper spelling flag on the same words. */
  override?: boolean;
}

export type LintFn = (text: string, dialect: DialectName) => Promise<LintHit[]>;

// ---------- Harper, loaded on first use ----------

type HarperModule = typeof import('harper.js');
type HarperLinter = InstanceType<HarperModule['LocalLinter']>;

/** One Harper linter, created on the first request (it takes about 200 MB), used by one check at a time. */
export function harperLint(): LintFn {
  let linter: Promise<{ l: HarperLinter; mod: HarperModule }> | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const make = async () => {
    const mod = await import('harper.js');
    const { binary } = await import('harper.js/binary');
    const l = new mod.LocalLinter({ binary, dialect: mod.Dialect.American });
    await l.setup();
    return { l, mod };
  };
  const once = async (text: string, dialect: DialectName): Promise<LintHit[]> => {
    linter ??= make();
    const { l, mod } = await linter;
    await l.setDialect(mod.Dialect[dialect]);
    const lints = await l.lint(text);
    return lints.map((x) => {
      const s = x.span();
      return {
        start: s.start,
        end: s.end,
        kind: x.lint_kind(),
        message: x.message(),
        suggestions: x.suggestions().map((g) => ({
          kind: g.kind() === mod.SuggestionKind.Remove ? 'remove' : g.kind() === mod.SuggestionKind.InsertAfter ? 'insert' : 'replace',
          text: g.get_replacement_text(),
        })),
        by: 'Harper' as const,
      };
    });
  };
  return (text, dialect) => {
    const run = queue.then(async () => {
      try {
        return await once(text, dialect);
      } catch {
        // A rare failure inside the WebAssembly module: start a fresh linter and try once more.
        linter = null;
        return once(text, dialect);
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };
}

// ---------- Argus's own rules (narrow, for errors Harper can miss) ----------

/** Third-person singular of a base verb: go -> goes, try -> tries, have -> has. */
export function thirdPerson(v: string): string {
  const w = v.toLowerCase();
  if (w === 'have') return 'has';
  if (w === 'be') return 'is';
  if (w === 'do' || w === 'go') return `${w}es`;
  if (/(s|sh|ch|x|z)$/.test(w)) return `${w}es`;
  if (/[^aeiou]y$/.test(w)) return `${w.slice(0, -1)}ies`;
  return `${w}s`;
}

const BASE_VERBS =
  'save|need|want|like|make|take|go|do|have|know|think|seem|look|work|help|cost|mean|say|get|come|give|use|run|feel|try|leave|call|keep|start|show|play|move|live|believe|bring|happen|write|sit|stand|lose|pay|meet|include|continue|learn|change|lead|understand|watch|follow|stop|create|speak|read|spend|grow|open|walk|win|offer|remember|love|consider|appear|buy|wait|serve|send|expect|build|stay|fall|reach|remain|cause|require|allow|provide|contain|depend|matter|belong|hurt|seem|sound|taste|smell|break|fix|load|crash|fail|break';
const COUNTABLE = 'people|persons|items|things|cars|students|users|customers|errors|mistakes|books|words|employees|members|children|options|choices|jobs|questions|problems|calories|visitors|tickets|apples|cases|patients|votes|seats|files|lines';
const COMPARATIVES = 'more|less|fewer|better|worse|rather|bigger|smaller|higher|lower|faster|slower|greater|larger|older|younger|longer|shorter|easier|harder|cheaper|stronger|weaker|richer|poorer|happier|busier|colder|hotter|warmer';
const TOO_WORDS = 'far|much|many|late|early|soon|fast|slow|cold|hot|big|small|long|short|high|low|expensive|difficult|hard|easy|good|bad|young|old|tired|busy|loud|quiet';
const PLURALS: Record<string, string> = { lifes: 'lives', wifes: 'wives', childs: 'children', tooths: 'teeth', foots: 'feet', mans: 'men', womans: 'women', gooses: 'geese', mouses: 'mice' };

/**
 * `override`: the rule's correction is better than a Harper spelling flag on the same words ("she dont" should
 * become "doesn't", not "don't").
 */
const OWN_RULES: { re: RegExp; group: number; fix: (m: RegExpExecArray) => string; message: string; kind: string; override?: boolean; whole?: boolean }[] = [
  { re: /\b(?:they|we|you)\s+(was)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'were'), message: 'Use "were" with they, we and you.', kind: 'Agreement' },
  { re: /\b(?:he|she|it)\s+(don't|dont|do not)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, /not/.test(m[1]!) ? 'does not' : "doesn't"), message: 'Use "doesn\'t" with he, she and it.', kind: 'Agreement', override: true },
  {
    re: new RegExp(`(?:^|[.!?;,]\\s*|\\b(?:and|but|because|so|that|when|if|then|since|although|while)\\s+)(?:he|she|it)\\s+(${BASE_VERBS})\\b(?!\\s+(?:be|to)\\b)`, 'gim'),
    group: 1,
    fix: (m) => keepCase(m[1]!, thirdPerson(m[1]!)),
    message: 'The verb must agree with he, she or it.',
    kind: 'Agreement',
  },
  { re: /\b(this\s+are)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'these are'), message: '"This" is singular: use "these are" (or "this is").', kind: 'Agreement', whole: true },
  { re: /\b(these\s+is)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'this is'), message: '"These" is plural: use "this is" (or "these are").', kind: 'Agreement', whole: true },
  { re: /\b(could|would|should|must|might)\s+(of)\b/gi, group: 2, fix: (m) => keepCase(m[2]!, 'have'), message: 'Use "have" rather than "of" after a modal verb.', kind: 'WordChoice' },
  { re: /\b(your)\s+welcome\b/gi, group: 1, fix: (m) => keepCase(m[1]!, "you're"), message: 'Use "you\'re" (you are) here.', kind: 'WordChoice' },
  { re: /\b(alot)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'a lot'), message: '"A lot" is two words.', kind: 'Spelling' },
  { re: /\b(its)\s+(?:not|been|too|to\s+(?:far|much|late|many))\b/gi, group: 1, fix: (m) => keepCase(m[1]!, "it's"), message: 'Use "it\'s" (it is or it has) here, not the possessive "its".', kind: 'WordChoice' },
  { re: new RegExp(`\\b(?:is|was|are|were|be|been|it's|its|far|way|much)\\s+(to)\\s+(?:${TOO_WORDS})\\b(?=\\s*(?:[.,!?;:]|$|for|to|and|but|so)\\b|\\s*[.,!?;:]|\\s*$)`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'too'), message: 'Use "too" (excessively) here, not "to".', kind: 'WordChoice', override: true },
  { re: new RegExp(`\\b(?:${COMPARATIVES})\\b(?:\\s+[a-z']+){0,2}?\\s+(then)\\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'than'), message: 'Use "than" in comparisons, not "then".', kind: 'WordChoice' },
  { re: new RegExp(`\\b(less)\\s+(?:${COUNTABLE})\\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'fewer'), message: 'Use "fewer" with things you can count.', kind: 'WordChoice' },
  { re: new RegExp(`\\b(${Object.keys(PLURALS).join('|')})\\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, PLURALS[m[1]!.toLowerCase()]!), message: 'Irregular plural.', kind: 'Spelling', override: true },
];

function keepCase(original: string, fix: string): string {
  return /^[A-Z]/.test(original) ? fix.charAt(0).toUpperCase() + fix.slice(1) : fix;
}

/** Code-unit index -> code-point index. */
function cpIndex(text: string, unit: number): number {
  return Array.from(text.slice(0, unit)).length;
}

export function ownRules(text: string): LintHit[] {
  const out: LintHit[] = [];
  for (const r of OWN_RULES) {
    r.re.lastIndex = 0;
    for (let m = r.re.exec(text); m; m = r.re.exec(text)) {
      const word = m[r.group]!;
      const at = m.index + m[0].lastIndexOf(word);
      const start = cpIndex(text, at);
      out.push({ start, end: start + Array.from(word).length, kind: r.kind, message: r.message, suggestions: [{ kind: 'replace', text: r.fix(m) }], by: 'Argus', override: r.override });
      if (m[0].length === 0) r.re.lastIndex++;
    }
  }
  return out;
}

// ---------- reading the question ----------

/** The text to check, from a field or a sentence such as `Check the grammar of: "Their going home."`. */
export function textFromQuestion(raw: string): string {
  const s = raw.trim();
  // Text in double or curly quotes (the longest such span), or in backticks.
  const quoted = [...s.matchAll(/"([^"]{2,})"|“([^”]{2,})”|`([^`]{2,})`|«([^»]{2,})»/g)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4])!.trim());
  if (quoted.length) return quoted.sort((a, b) => b.length - a.length)[0]!;
  // 'Single quoted' only right after a colon or the word "text"/"sentence", where an apostrophe can't be meant.
  const single = /(?::|\b(?:text|sentence|paragraph|phrase))\s*'(.{2,})'\s*[.?!]?\s*$/s.exec(s);
  if (single) return single[1]!.trim();
  const instruction =
    /^(?:please\s+|can you\s+|could you\s+|kindly\s+)?(?:check|correct|proofread|fix|review|find|identify|spot|list|highlight|spell[- ]?check|grammar[- ]?check|are there|is there|does|do)\b[^:\n]{0,120}?(?:grammar|spelling|spelled|spelt|errors?|mistakes?|typos?|text|sentence|paragraph|correct|right)\b[^:\n]{0,60}?(?::|\?)\s*/i;
  const m = instruction.exec(s);
  if (m && s.length - m[0].length >= 2) return unquote(s.slice(m[0].length));
  const colon = s.indexOf(':');
  if (colon > 0 && colon < 160 && /grammar|spell|error|mistake|typo|proofread|correct|check/i.test(s.slice(0, colon)) && s.slice(colon + 1).trim().split(/\s+/).length >= 2) {
    return unquote(s.slice(colon + 1));
  }
  return unquote(s);
}

export function dialectFrom(...texts: (string | null)[]): DialectName | null {
  const t = texts.filter(Boolean).join(' ');
  if (/\b(british|uk|u\.k\.|england|en[-_]gb)\b/i.test(t)) return 'British';
  if (/\b(australian|en[-_]au)\b/i.test(t)) return 'Australian';
  if (/\b(canadian|en[-_]ca)\b/i.test(t)) return 'Canadian';
  if (/\b(indian english|en[-_]in)\b/i.test(t)) return 'Indian';
  if (/\b(american|us english|u\.s\. english|en[-_]us)\b/i.test(t)) return 'American';
  return null;
}

const NOT_ENGLISH_NAMES =
  /^(fr|french|français|de|german|deutsch|es|spanish|español|it|italian|italiano|pt|portuguese|português|nl|dutch|ru|russian|zh|chinese|ja|japanese|ko|korean|ar|arabic|hi|hindi|tr|turkish|pl|polish|sv|swedish|id|indonesian|vi|vietnamese)(?:[-_][a-z]{2})?$/i;

const EN_WORDS = new Set('the a an and or but is are was were be been to of in on at for with that this it i you he she we they not have has had do does did will would can could should my your his her their our its as by from so if what which who when there here than then'.split(' '));
const FOREIGN_WORDS = new Set(
  'le la les des est et une un pour avec dans sur pas qui que je tu il elle nous vous ils der die das und ist nicht ein eine ich du sie wir mit auf zu den dem el los las por con para una es del lo como pero muy il di che non per sono gli della è não um uma com os da do em ao och att det är jag och het een niet ik je zijn van'.split(
    ' ',
  ),
);

/** A rough check that the text is not English: mostly common words of other languages, or a non-Latin script. */
export function looksNotEnglish(text: string): string | null {
  const letters = text.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 6) {
    const latin = letters.replace(/[^\p{Script=Latin}]/gu, '').length;
    if (latin / letters.length < 0.5) return 'it is not written in the Latin alphabet';
  }
  const words = text.toLowerCase().match(/\p{L}+/gu) ?? [];
  if (words.length < 4) return null;
  const en = words.filter((w) => EN_WORDS.has(w)).length;
  const fo = words.filter((w) => FOREIGN_WORDS.has(w)).length;
  if (fo >= 2 && fo > en * 2) return 'most of its common words are not English';
  return null;
}

// ---------- the check ----------

const STYLE_KINDS = new Set(['Readability', 'Enhancement', 'Style', 'Redundancy', 'Regionalism']);
const SPELLING_KINDS = new Set(['Spelling', 'Typo', 'BoundaryError']);

export interface Correction {
  original: string;
  suggestion: string | null;
  alternatives: string[];
  offset: number;
  length: number;
  type: 'spelling' | 'grammar' | 'punctuation' | 'capitalization' | 'style';
  rule: string;
  message: string;
  found_by: string;
}

function typeOf(kind: string): Correction['type'] {
  if (SPELLING_KINDS.has(kind)) return 'spelling';
  if (kind === 'Capitalization') return 'capitalization';
  if (kind === 'Punctuation' || kind === 'Formatting') return 'punctuation';
  if (STYLE_KINDS.has(kind)) return 'style';
  return 'grammar';
}

/** Apply the first suggestion of each hit, right to left, skipping overlaps. Works on code points. */
export function applyFixes(text: string, hits: LintHit[]): string {
  const chars = Array.from(text);
  let lastStart = Infinity;
  for (const h of [...hits].sort((a, b) => b.start - a.start || b.end - a.end)) {
    const s = h.suggestions[0];
    if (!s || h.end > lastStart) continue;
    if (s.kind === 'remove') chars.splice(h.start, h.end - h.start);
    else if (s.kind === 'insert') chars.splice(h.end, 0, ...Array.from(s.text));
    else chars.splice(h.start, h.end - h.start, ...Array.from(s.text));
    lastStart = h.start;
  }
  return chars.join('');
}

const q = (s: string) => `"${s}"`;

export class GrammarCheck {
  private readonly lint: LintFn;
  private readonly now: () => number;

  constructor(opts: { lint?: LintFn; now?: () => number } = {}) {
    this.lint = opts.lint ?? harperLint();
    this.now = opts.now ?? Date.now;
  }

  private async hits(text: string, dialect: DialectName): Promise<LintHit[]> {
    let harper = await this.lint(text, dialect);
    const overlaps = (a: LintHit, b: LintHit) => a.start < b.end && b.start < a.end;
    const own: LintHit[] = [];
    for (const o of ownRules(text)) {
      const clash = harper.filter((h) => overlaps(h, o));
      if (!clash.length) own.push(o);
      else if (o.override && clash.every((h) => SPELLING_KINDS.has(h.kind) || h.kind === 'WordChoice')) {
        harper = harper.filter((h) => !clash.includes(h));
        own.push(o);
      }
    }
    // Two own rules on the same words: keep the first.
    const kept = own.filter((o, i) => !own.slice(0, i).some((p) => overlaps(o, p)));
    return [...harper, ...kept].sort((a, b) => a.start - b.start);
  }

  async check(input: Query): Promise<Result> {
    const question = pick(input, 'question', 'q', 'query');
    const field = pick(input, 'text', 'content', 'sentence', 'input', 'document');
    const language = pick(input, 'language', 'lang', 'dialect', 'locale');
    let text = field ? textFromQuestion(field) : question ? textFromQuestion(question) : null;
    // A bare instruction ("Check the grammar") carries no text to check.
    if (text && /^(?:please\s+)?(?:check|proofread|correct|fix|review|spell[- ]?check)\b[\w\s'-]{0,40}?(?:grammar|spelling|text|typos?|errors?|mistakes?)?[.?!]?$/i.test(text) && text.split(/\s+/).length <= 6) text = null;
    if (!text) return fail(400, 'Give the text to check, in the text field or quoted in the question');
    text = text.replace(/\r\n/g, '\n');
    if (text.length > MAX_TEXT) return fail(400, `text must be at most ${MAX_TEXT} characters (this one has ${text.length})`);
    if (language && NOT_ENGLISH_NAMES.test(language.trim())) return fail(422, `Argus checks English text only; "${language}" was asked for`);
    const foreign = looksNotEnglish(text);
    if (foreign) return fail(422, `This text does not look like English (${foreign}); Argus checks English text only`);

    const named = dialectFrom(language, question, field === text ? null : field);
    let dialect: DialectName = named ?? 'American';
    let hits: LintHit[];
    try {
      hits = await this.hits(text, dialect);
      if (!named) {
        const countErr = (h: LintHit[]) => h.filter((x) => !STYLE_KINDS.has(x.kind)).length;
        const british = await this.hits(text, 'British');
        if (countErr(british) < countErr(hits)) {
          hits = british;
          dialect = 'British';
        }
      }
    } catch {
      return fail(503, 'The grammar checker failed on this text; try again shortly');
    }

    const chars = Array.from(text);
    const corrections: Correction[] = hits.map((h) => ({
      original: chars.slice(h.start, h.end).join(''),
      suggestion: h.suggestions[0] ? (h.suggestions[0].kind === 'remove' ? '' : h.suggestions[0].kind === 'insert' ? chars.slice(h.start, h.end).join('') + h.suggestions[0].text : h.suggestions[0].text) : null,
      alternatives: h.suggestions.slice(1, 4).map((s) => s.text),
      offset: h.start,
      length: h.end - h.start,
      type: typeOf(h.kind),
      rule: h.kind,
      message: h.message,
      found_by: h.by,
    }));
    const errors = corrections.filter((c) => c.type !== 'style');
    const style = corrections.filter((c) => c.type === 'style');
    const fixable = hits.filter((h) => !STYLE_KINDS.has(h.kind));
    const corrected = applyFixes(text, fixable);
    const counts = (['spelling', 'grammar', 'punctuation', 'capitalization'] as const)
      .map((t) => [t, errors.filter((e) => e.type === t).length] as const)
      .filter(([, n]) => n > 0);
    const when = utcStamp(this.now());
    const how = `Checked offline with Harper ${HARPER_VERSION} in ${dialect} English${named ? '' : dialect === 'British' ? ' (no dialect was named and the text uses British spelling)' : ' (no dialect was named)'} on ${when}.`;
    let answer: string;
    if (!errors.length) {
      answer = `No spelling or grammar errors were found in the text. ${how}${style.length ? ` There ${style.length === 1 ? 'is 1 style suggestion' : `are ${style.length} style suggestions`}, which are not errors.` : ''}`;
    } else {
      const shown = errors.slice(0, 8).map((e) => (e.suggestion === null ? `${q(e.original)} (${e.message.replace(/\.$/, '')})` : e.suggestion === '' ? `remove ${q(e.original)}` : `${q(e.original)} → ${q(e.suggestion)}`));
      const more = errors.length > 8 ? `, and ${errors.length - 8} more` : '';
      answer = `Found ${errors.length} error${errors.length === 1 ? '' : 's'} (${counts.map(([t, n]) => `${n} ${t}`).join(', ')}): ${shown.join('; ')}${more}. Corrected text: ${q(corrected)} ${how}`;
    }
    return {
      status: 200,
      body: {
        has_errors: errors.length > 0,
        error_count: errors.length,
        spelling_errors: errors.filter((e) => e.type === 'spelling').length,
        grammar_errors: errors.filter((e) => e.type !== 'spelling').length,
        corrected_text: corrected,
        corrections: errors,
        style_suggestions: style,
        language: 'English',
        dialect,
        characters: text.length,
        checked_at: new Date(this.now()).toISOString(),
        answer,
        confidence: errors.length ? 0.85 : 0.75,
        explanation: `The text (${text.length} characters) was checked on Argus's server with Harper ${HARPER_VERSION}, an open-source, offline, rule-based English grammar and spelling checker (Apache-2.0), plus a few agreement rules of Argus's own; nothing was sent to an outside service. Each correction names which checker found it. A rule-based checker can miss errors, so "no errors found" is not a guarantee.`,
        source: `Harper ${HARPER_VERSION} (harper.js, github.com/automattic/harper), run offline`,
      },
    };
  }
}

export function registerGrammarMiner(app: FastifyInstance, g: GrammarCheck, opts: { yamls: Record<string, string>; logger: Logger; now?: () => number }): void {
  const route = plainRouter(app, { logger: opts.logger, tag: 'telegraph grammar request', ratePerSec: 5, now: opts.now });
  route('/telegraph/miner/grammar', (input) => g.check(input));
  app.get('/telegraph/miner/grammar/health', async () => ({ ok: true, intents: ['GRAMMAR_SPELL_CHECK_GENERAL'], auth: 'none', checker: `Harper ${HARPER_VERSION}` }));
  serveYamls(app, GRAMMAR_YAMLS, opts.yamls);
}
