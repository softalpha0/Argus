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

/** Common verbs in their base form, for agreement rules ("he go", "can sings", "does he likes"). */
const VERB_LIST =
  'accept|act|add|admit|agree|allow|answer|appear|apply|argue|arrive|ask|attack|avoid|bake|be|bear|beat|become|begin|believe|belong|bite|blame|blow|boil|borrow|break|breathe|bring|build|burn|buy|call|care|carry|catch|cause|change|charge|chase|check|choose|clean|climb|close|collect|come|compare|complain|complete|consider|contain|continue|cook|cost|count|cover|crash|create|cross|cry|cut|dance|decide|deliver|depend|describe|deserve|design|destroy|die|dig|disagree|discover|discuss|do|draw|dream|dress|drink|drive|drop|earn|eat|enjoy|enter|escape|exist|expect|explain|fail|fall|feed|feel|fight|fill|find|finish|fit|fix|fly|follow|forget|forgive|freeze|get|give|go|grow|guess|hang|happen|hate|have|hear|help|hide|hit|hold|hope|hurt|imagine|improve|include|increase|invite|join|jump|keep|kick|kill|kiss|know|laugh|lead|learn|leave|lend|let|lie|like|listen|live|load|look|lose|love|make|manage|marry|matter|mean|meet|mention|miss|move|need|notice|offer|open|order|own|paint|pass|pay|perform|pick|plan|play|pray|prefer|prepare|prevent|print|promise|protect|provide|pull|push|put|reach|read|realize|receive|recommend|refuse|relax|remain|remember|remove|rent|repair|repeat|reply|report|require|rest|return|ride|ring|rise|run|save|say|see|seem|sell|send|serve|shake|share|shine|shoot|shop|shout|show|shut|sing|sink|sit|sleep|smell|smile|smoke|solve|sound|speak|spell|spend|stand|start|stay|steal|stop|study|succeed|suggest|suit|support|suppose|swim|take|talk|taste|teach|tell|tend|thank|think|throw|touch|train|travel|treat|try|turn|understand|use|visit|vote|wait|wake|walk|want|warn|wash|watch|wear|win|wish|wonder|work|worry|write';
const VERBS = new Set(VERB_LIST.split('|'));
/** For "he go" -> "he goes": without verbs whose past tense looks the same ("it cost", "he put") and "be". */
const THIRD_PERSON_VERBS = VERB_LIST.split('|').filter((v) => !['cost', 'cut', 'hit', 'hurt', 'put', 'let', 'shut', 'read', 'beat', 'be', 'bear'].includes(v)).join('|');

/** The base verb of a third-person form, if it is one we know: goes -> go, tries -> try, likes -> like. */
export function baseOf(w: string): string | null {
  const l = w.toLowerCase();
  if (l === 'has') return 'have';
  if (l === 'is') return 'be';
  if (l === 'does') return 'do';
  if (l === 'goes') return 'go';
  const tries = [l.endsWith('ies') ? `${l.slice(0, -3)}y` : '', l.endsWith('es') ? l.slice(0, -2) : '', l.endsWith('s') ? l.slice(0, -1) : ''];
  for (const t of tries) if (t && VERBS.has(t)) return t;
  return null;
}

/** Nouns that never come straight after existential "there" or after "they're"/"you're"/"who's". */
const NOUNS =
  'house|home|car|cars|dog|dogs|cat|cats|parents|children|kids|friends|friend|family|team|company|money|job|jobs|work|office|room|rooms|school|teacher|mother|father|mom|dad|brother|sister|son|daughter|baby|wife|husband|boss|names|name|phone|book|books|bags|bag|keys|clothes|shoes|food|lunch|dinner|homework|project|plans|plan|idea|ideas|opinion|opinions|business|website|app|account|address|email|message|order|products|product|team|garden|street|city|country|neighbors|neighbours|teachers|students|customers|employees|staff|website|computer|laptop|tickets|ticket|flight|hotel|trip|life|lives|health|problem|problems|own';
const NOUN_SET = new Set(NOUNS.split('|'));
/** After "they're": singular things that a group of people can't be ("they're house"), so the possessive is meant. */
const THEYRE_NOUNS = 'house|car|dog|cat|phone|book|bag|homework|project|opinion|account|address|email|website|computer|laptop|flight|hotel|name|own|job|garden|office|room|lunch|dinner';
/** After "you're": the same, plus relatives and belongings ("you're mother", "you're keys"). */
const YOURE_NOUNS = `${THEYRE_NOUNS}|mother|father|mom|dad|brother|sister|son|daughter|wife|husband|parents|children|kids|keys|clothes|shoes|message|order|tickets|ticket|trip|plans|idea|ideas|money|books|bags`;
const WHOS_NOUNS = 'book|car|house|dog|cat|phone|bag|keys|turn|idea|fault|job|money|jacket|coat|pen|seat|name|problem|responsibility|side|umbrella|wallet|laptop';

const COLLECTIVES = new Set('team|committee|staff|family|government|group|band|company|crowd|audience|jury|council|board|class|public|management|crew|faculty|majority|minority|couple|police|army|club|party|union|firm|orchestra|choir|cabinet|parliament|congress|senate|panel'.split('|'));
const IRREGULAR_PLURALS = new Set('people|children|men|women|feet|teeth|mice|geese|cattle|police|oxen|dice'.split('|'));
const SINGULAR_S = new Set(
  'news|series|species|means|lens|gas|canvas|atlas|alias|bias|chaos|ethos|cosmos|measles|diabetes|billiards|headquarters|crossroads|iris|yes|this|thus|always|perhaps|was|has|is|does|its|his|hers|ours|yours|theirs|whereas|across|bus|plus'.split('|'),
);
/** Adjectives used as plural nouns ("the rich are"), number words, and other words that are not a singular subject. */
const NOT_SINGULAR = new Set(
  'rich|poor|young|old|elderly|wealthy|sick|dead|living|homeless|unemployed|best|worst|other|others|first|last|few|many|most|following|former|latter|same|blind|deaf|brave|wise|innocent|guilty|injured|wounded|disabled|accused|two|three|four|five|six|seven|eight|nine|ten|both|all|several|various|same|only|rest|remaining|data|media|english|french|british|american|chinese|japanese|dutch|swiss|irish|faithful|faithless|lucky|chosen|undersigned|sheep|fish|deer|aircraft|offspring|salmon|trout|moose|bison|swine|series|species'.split('|'),
);

function singularNoun(w: string): boolean {
  const l = w.toLowerCase();
  if (w !== l || NOT_SINGULAR.has(l) || COLLECTIVES.has(l) || IRREGULAR_PLURALS.has(l)) return false;
  if (SINGULAR_S.has(l) || /(ss|us|is|ous|ics)$/.test(l)) return !/ics$/.test(l);
  return !/s$/.test(l);
}
function pluralNoun(w: string): boolean {
  const l = w.toLowerCase();
  if (w !== l || COLLECTIVES.has(l) || NOT_SINGULAR.has(l)) return false;
  if (IRREGULAR_PLURALS.has(l)) return true;
  if (SINGULAR_S.has(l) || /(ss|us|is|ous|ics|'s)$/.test(l)) return false;
  return /[^s]s$/.test(l) && l.length > 3;
}

const COMPARATIVES = 'more|less|fewer|better|worse|rather|bigger|smaller|higher|lower|faster|slower|greater|larger|older|younger|longer|shorter|easier|harder|cheaper|stronger|weaker|richer|poorer|happier|busier|colder|hotter|warmer';
const DOUBLE_COMPARE =
  'smarter|bigger|better|worse|faster|slower|taller|shorter|older|younger|higher|lower|easier|harder|cheaper|stronger|weaker|richer|poorer|happier|busier|colder|hotter|warmer|cooler|larger|smaller|greater|longer|nicer|cleaner|quicker|louder|quieter|safer|simpler|brighter|darker|heavier|lighter|deeper|wider|thicker|thinner|prettier|uglier|funnier|angrier|healthier|wealthier|closer|further|farther|smartest|biggest|best|worst|fastest|slowest|tallest|shortest|oldest|youngest|highest|lowest|easiest|hardest|cheapest|strongest|weakest|richest|poorest|happiest|busiest|coldest|hottest|largest|smallest|greatest|longest|nicest|cleanest|quickest|loudest|safest|simplest|brightest|darkest|heaviest|deepest|widest|prettiest|funniest|healthiest|closest';
const COUNTABLE = 'people|persons|items|things|cars|students|users|customers|errors|mistakes|books|words|employees|members|children|options|choices|jobs|questions|problems|calories|visitors|tickets|apples|cases|patients|votes|seats|files|lines';
const TOO_WORDS = 'far|much|many|late|early|soon|fast|slow|cold|hot|big|small|long|short|high|low|expensive|difficult|hard|easy|good|bad|young|old|tired|busy|loud|quiet';
const PLURALS: Record<string, string> = { lifes: 'lives', wifes: 'wives', childs: 'children', tooths: 'teeth', foots: 'feet', mans: 'men', womans: 'women', gooses: 'geese', mouses: 'mice' };
const PARTICIPLES: Record<string, string> = {
  went: 'gone', wrote: 'written', ate: 'eaten', took: 'taken', gave: 'given', saw: 'seen', did: 'done', came: 'come', ran: 'run', began: 'begun',
  drank: 'drunk', broke: 'broken', spoke: 'spoken', chose: 'chosen', drove: 'driven', forgot: 'forgotten', knew: 'known', threw: 'thrown',
  grew: 'grown', flew: 'flown', swam: 'swum', sang: 'sung', rode: 'ridden', stole: 'stolen', froze: 'frozen', woke: 'woken', wore: 'worn',
  tore: 'torn', hid: 'hidden', fell: 'fallen', shook: 'shaken', sank: 'sunk', shrank: 'shrunk', blew: 'blown',
  drew: 'drawn', forgave: 'forgiven', mistook: 'mistaken', overtook: 'overtaken', undertook: 'undertaken',
};
const PASSIVE_OK = 'wrote|ate|took|gave|stole|spoke|chose|drove|forgot|threw|froze|wore|tore|hid|shook|saw|bit|blew|drew|forgave|mistook|knew';
const SUBJ: Record<string, string> = { me: 'I', him: 'he', her: 'she', them: 'they', us: 'we', i: 'I', he: 'he', she: 'she', they: 'they', we: 'we' };
const PLURAL_VERB: Record<string, string> = { is: 'are', was: 'were', has: 'have', does: 'do', "doesn't": "don't", "isn't": "aren't", "wasn't": "weren't", "hasn't": "haven't" };
const SINGULAR_VERB: Record<string, string> = { have: 'has', are: 'is', were: 'was', do: 'does', "don't": "doesn't", "aren't": "isn't", "weren't": "wasn't", "haven't": "hasn't" };

/** Where a subject can start: the start of a sentence or clause. */
const SP = String.raw`(?:^|[.!?;:]\s+|\n\s*|\b(?:and|but|because|so|that|when|since|although|though|while|after|before|until|once|now that)\s+)`;
/** The same, without "if"/"as" clauses (where "were" can be subjunctive) and without "that" (a relative pronoun). */
const SP_STRICT = String.raw`(?:^|[.!?;:]\s+|\n\s*|\b(?:and|but|because|so|when|since|although|while)\s+)`;
const FOLLOWS_THERE =
  String.raw`(?:\s*(?:[.,!?;:)]|$)|\s+(?:on|at|by|with|and|but|or|is|are|was|were|yet|now|today|tonight|yesterday|tomorrow|again|before|already|soon|later|too|alone|together|often|instead|since|until|when|while|because|so|from|anymore|forever|right now|last\s+(?:week|night|year|month|time))\b)`;
const ING = 'going|coming|doing|trying|planning|getting|making|looking|working|playing|waiting|leaving|taking|saying|telling|asking|running|sitting|standing|living|moving|staying|sleeping|eating|talking|walking|watching|thinking|hoping|starting|selling|buying|building|using|writing|reading|announcing|launching|expecting|losing|winning|arriving|bringing|sending|giving|calling|meeting';

function keepCase(original: string, fix: string): string {
  return /^[A-Z]/.test(original) ? fix.charAt(0).toUpperCase() + fix.slice(1) : fix;
}
const CLAUSE_START = /^(?:[.!?;:]\s+|\n\s*|(?:and|but|because|so|that|when|since|although|though|while|after|before|until|once|now that)\s+)/i;
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

interface OwnRule {
  re: RegExp;
  group: number;
  /** The replacement, or null when this match is not an error after all. */
  fix: (m: RegExpExecArray) => string | null;
  message: string;
  kind: string;
  /** The rule's correction replaces a Harper hit on the same words (Harper's is wrong or weaker there). */
  override?: boolean;
}

/** "Me and him goes" -> "He and I go"; "Me and my friend is" -> "My friend and I are". */
function meAndHim(m: RegExpExecArray): string | null {
  const phrase = m[1]!;
  const verb = m[2]!;
  const [left, right] = phrase.split(/\s+and\s+/i) as [string, string];
  const other = [left, right].find((p) => !/^(me|i)$/i.test(p));
  if (!other) return null;
  const pronoun = SUBJ[other.toLowerCase()];
  const otherFixed = pronoun ?? other.charAt(0).toLowerCase() + other.slice(1);
  const lv = verb.toLowerCase();
  const verbFixed = PLURAL_VERB[lv] ?? (baseOf(lv) && !['be', 'have', 'do'].includes(baseOf(lv)!) ? baseOf(lv)! : verb);
  const out = `${otherFixed} and I ${verbFixed}`;
  return /^[A-Z]/.test(phrase) ? cap(out) : out;
}

const OWN_RULES: OwnRule[] = [
  // Pronoun case and agreement in a compound subject.
  {
    re: new RegExp(String.raw`${SP}((?:[Mm]e|[Hh]im|[Hh]er|[Tt]hem|[Uu]s)\s+and\s+(?:me|I|him|her|them|us|my\s+[a-z]+|his\s+[a-z]+|her\s+[a-z]+|the\s+[a-z]+|[A-Z][a-z]+)|(?:[Mm]y\s+[a-z]+|[Hh]is\s+[a-z]+|[Tt]he\s+[a-z]+|[A-Z][a-z]+|[Hh]e|[Ss]he|[Tt]hey|[Ww]e)\s+and\s+me)\s+((?:is|was|has|does|doesn't|are|were|have|do|go|goes|went|[a-z]+s|[a-z]+ed|will|can|could|would|should|must|might|may))\b`, 'gm'),
    group: 0,
    fix: meAndHim,
    message: 'Use subject pronouns (I, he, she, we, they) for the people doing the action, with the verb in the plural.',
    kind: 'Agreement',
    override: true,
  },
  { re: /\b(?:[Bb]etween|for|to|with|from|like|except|of|about|behind|without|against|among|toward|towards|near|by)\s+(?:you|him|her|them|us|my\s+[a-z]+|his\s+[a-z]+)\s+and\s+(I)(?='?\s*(?:[,.;:!?)]|$))/gm, group: 1, fix: () => 'me', message: 'After a preposition, use "me", not "I".', kind: 'Agreement' },
  { re: /\b(?:they|we|you)\s+(is)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'are'), message: 'Use "are" with they, we and you.', kind: 'Agreement' },
  { re: /\b(?:they|we|you)\s+(was)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'were'), message: 'Use "were" with they, we and you.', kind: 'Agreement' },
  { re: /\b(?:he|she|it)\s+(don't|dont|do not)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, /not/.test(m[1]!) ? 'does not' : "doesn't"), message: 'Use "doesn\'t" with he, she and it.', kind: 'Agreement', override: true },
  {
    re: new RegExp(`(?:^|[.!?;,]\\s*|\\b(?:and|but|because|so|when|if|then|since|although|while)\\s+)(?:he|she|it)\\s+(${THIRD_PERSON_VERBS})\\b(?!\\s+(?:be|to|not)\\b)`, 'gim'),
    group: 1,
    fix: (m) => keepCase(m[1]!, thirdPerson(m[1]!)),
    message: 'The verb must agree with he, she or it.',
    kind: 'Agreement',
  },
  // A modal or "do" is followed by the plain verb: "can sings" -> "can sing", "does he likes" -> "does he like".
  {
    re: /\b(?:can|could|will|would|should|must|might|may|shall|cannot|can't|won't|wouldn't|shouldn't|couldn't|mustn't|doesn't|didn't|don't|does not|did not|do not)\s+([a-z]+s)\b/gi,
    group: 1,
    fix: (m) => {
      const b = baseOf(m[1]!);
      return b && b !== 'be' ? b : null;
    },
    message: 'After a modal verb or "do", use the plain form of the verb.',
    kind: 'Agreement',
  },
  {
    re: /\b(?:does|did|do|will|would|can|could|should|shall|may|might|must)\s+(?:he|she|it|they|we|you|I|anyone|anybody|someone|somebody|everyone|everybody)\s+([a-z]+s)\b/gi,
    group: 1,
    fix: (m) => {
      const b = baseOf(m[1]!);
      return b && b !== 'be' ? b : null;
    },
    message: 'After "does", "did" or a modal verb, use the plain form of the verb.',
    kind: 'Agreement',
  },
  { re: /\b(?:I|you|we|they)\s+(?:am|are)\s+(agree|disagree)\b/g, group: 0, fix: (m) => m[0].replace(/\s+(?:am|are)\s+/, ' '), message: '"Agree" is a verb: "I agree", not "I am agree".', kind: 'Agreement' },
  { re: /\b(?:he|she|it)\s+is\s+(agree|disagree)\b/gi, group: 0, fix: (m) => m[0].replace(/\s+is\s+(\w+)/, ' $1s'), message: '"Agree" is a verb: "she agrees", not "she is agree".', kind: 'Agreement' },
  // Singular subject, plural verb (and the reverse), where the subject starts a sentence or clause.
  {
    re: new RegExp(String.raw`${SP_STRICT}(?:[Tt]he|[Tt]his|[Tt]hat|[Aa]|[Aa]n|[Mm]y|[Oo]ur|[Yy]our|[Hh]is|[Hh]er|[Ii]ts|[Tt]heir|[Ee]very)\s+([a-z]+)\s+(have|are|were|do|don't|aren't|weren't|haven't)\b`, 'gm'),
    group: 2,
    fix: (m) => (singularNoun(m[1]!) ? keepCase(m[2]!, SINGULAR_VERB[m[2]!.toLowerCase()]!) : null),
    message: 'The subject is singular, so the verb must be singular too.',
    kind: 'Agreement',
  },
  {
    re: new RegExp(String.raw`${SP_STRICT}(?:[Tt]he|[Tt]hese|[Tt]hose|[Mm]y|[Oo]ur|[Yy]our|[Hh]is|[Hh]er|[Ii]ts|[Tt]heir|[Ss]ome|[Mm]any|[Mm]ost|[Aa]ll|[Bb]oth|[Ss]everal)\s+([a-z]+)\s+(has|is|was|does|doesn't|isn't|wasn't|hasn't)\b`, 'gm'),
    group: 2,
    fix: (m) => (pluralNoun(m[1]!) ? keepCase(m[2]!, PLURAL_VERB[m[2]!.toLowerCase()]!) : null),
    message: 'The subject is plural, so the verb must be plural too.',
    kind: 'Agreement',
  },
  {
    re: /\b(?:[Ee]ach|[Ee]ither|[Nn]either|[Oo]ne|[Ee]very one)\s+of\s+(?:(?:the|my|our|your|his|her|their|these|those)\s+[a-z]+|them|us|you)\s+(have|are|were|do|don't|aren't|weren't|haven't)\b/g,
    group: 1,
    fix: (m) => keepCase(m[1]!, SINGULAR_VERB[m[1]!.toLowerCase()]!),
    message: '"Each of", "one of", "either of" and "neither of" take a singular verb.',
    kind: 'Agreement',
  },
  {
    re: /\b[Tt]he\s+(?:list|number|set|collection|box|bag|price|cost|quality|value|amount|total|size|level|percentage|range|source|cause|result)\s+of\s+(?:the\s+)?[a-z]+\s+(have|are|were|haven't|aren't|weren't)\b/g,
    group: 1,
    fix: (m) => keepCase(m[1]!, SINGULAR_VERB[m[1]!.toLowerCase()]!),
    message: 'The subject is the singular noun before "of", so the verb is singular.',
    kind: 'Agreement',
  },
  {
    re: new RegExp(String.raw`${SP_STRICT}(?:[Ee]veryone|[Ee]verybody|[Ss]omeone|[Ss]omebody|[Nn]obody|[Nn]o one|[Aa]nyone|[Aa]nybody|[Ee]verything|[Ss]omething|[Nn]othing|[Ee]ach)(?:\s+(?:in|at|on|from|with)\s+(?:the\s+|my\s+|our\s+|this\s+|that\s+|your\s+|his\s+|her\s+|their\s+)?[a-z]+)?\s+(have|are|were|do|don't|aren't|weren't|haven't)\b`, 'gm'),
    group: 1,
    fix: (m) => keepCase(m[1]!, SINGULAR_VERB[m[1]!.toLowerCase()]!),
    message: 'Words such as "everyone", "someone" and "each" take a singular verb.',
    kind: 'Agreement',
  },
  {
    re: /\b[Tt]here(?:'s|\s+(is|was|isn't|wasn't))\s+(?:many|several|few|a few|numerous|various|two|three|four|five|six|seven|eight|nine|ten|dozens of|hundreds of|thousands of|lots of|plenty of)\s+[a-z]+s\b/g,
    group: -1,
    fix: (m) => (m[1] ? keepCase(m[1], { is: 'are', was: 'were', "isn't": "aren't", "wasn't": "weren't" }[m[1].toLowerCase()]!) : null),
    message: 'With a plural noun after it, "there" takes a plural verb.',
    kind: 'Agreement',
    override: true,
  },
  { re: /\b([Yy]our)\s+welcome\b(?=\s*(?:[.,!?;]|$|to\b|back\b|here\b|anytime\b|any time\b))/g, group: 1, fix: (m) => keepCase(m[1]!, "you're"), message: '"You\'re welcome" means "you are welcome".', kind: 'WordChoice', override: true },
  { re: /\b(this\s+are)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'these are'), message: '"This" is singular: use "these are" (or "this is").', kind: 'Agreement' },
  { re: /\b(these\s+is)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'this is'), message: '"These" is plural: use "this is" (or "these are").', kind: 'Agreement' },
  // Their, there and they're.
  {
    re: new RegExp(String.raw`${SP}([Tt]heir|[Tt]here)\s+(?:${ING})\b`, 'gm'),
    group: 1,
    fix: (m) => keepCase(m[1]!, "they're"),
    message: 'Use "they\'re" (they are) here.',
    kind: 'WordChoice',
    override: true,
  },
  {
    re: new RegExp(String.raw`${SP}(their)\s+(?:is|are|was|were|isn't|aren't|wasn't|weren't|seems|seem|appears|appear|must be|might be|may be|will be|has been|have been|used to be)\b`, 'gim'),
    group: 1,
    fix: (m) => keepCase(m[1]!, 'there'),
    message: 'Use "there" here ("there is", "there are").',
    kind: 'WordChoice',
  },
  {
    re: new RegExp(String.raw`\b(?:over|in|out|up|down|from|go|went|gone|going|been|sit|sat|stay|stayed|live|lived|put|left|get|got|move|moved|here and|back|be|was|were|is|are|meet|met|stop|stopped|arrive|arrived|drive|drove|walk|walked|travel|travelled|traveled)\s+(their)(?=${FOLLOWS_THERE})`, 'gim'),
    group: 1,
    fix: (m) => keepCase(m[1]!, 'there'),
    message: 'Use "there" (a place) here, not the possessive "their".',
    kind: 'WordChoice',
    override: true,
  },
  {
    re: new RegExp(String.raw`${SP}([Tt]here)\s+(?:${NOUNS})\b|\b([Tt]hey're|[Tt]hey’re)\s+(?:${THEYRE_NOUNS})\b`, 'gm'),
    group: -1,
    fix: (m) => keepCase(m[1] ?? m[2]!, 'their'),
    message: 'Use the possessive "their" before a noun.',
    kind: 'WordChoice',
    override: true,
  },
  { re: new RegExp(String.raw`\b(you're|you’re)\s+(?:${YOURE_NOUNS})\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'your'), message: 'Use the possessive "your" before a noun.', kind: 'WordChoice', override: true },
  { re: new RegExp(String.raw`\b(who's|who’s)\s+(?:${WHOS_NOUNS})\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'whose'), message: 'Use "whose" to ask who something belongs to.', kind: 'WordChoice', override: true },
  {
    re: /\b(your)\s+(?:going|coming|getting|trying|not|always|never|a|an|the|kidding|joking)\b(?!-)/gi,
    group: 1,
    fix: (m) => keepCase(m[1]!, "you're"),
    message: 'Use "you\'re" (you are) here.',
    kind: 'WordChoice',
    override: true,
  },
  { re: /\b(your)\s+(?:welcome|right|wrong|sure|late|early|lucky|amazing|correct|fine)(?=\s*(?:[.,!?;:]|$))/gim, group: 1, fix: (m) => keepCase(m[1]!, "you're"), message: 'Use "you\'re" (you are) here.', kind: 'WordChoice', override: true },
  // Weather and whether.
  {
    re: /\b(?:know|knew|decide|decided|deciding|wonder|wondered|wondering|ask|asked|asking|see|check|tell|told|determine|determined|sure|unsure|doubt|matter|consider|considering|choose|unclear|clear|regardless of|depends on|depending on|depend on|debate|discuss|discussed|whether|idea|care|understand|confirm|verify|find out|figure out|guess|predict|unknown|uncertain|undecided)\s+(weather)\b(?=\s+(?:or|to\s+[a-z]+|it|they|we|he|she|I|you|there|this|that|the|a|an|our|my|your|his|her|their|its|any|anyone|people)\b)/gi,
    group: 1,
    fix: (m) => keepCase(m[1]!, 'whether'),
    message: 'Use "whether" (if) here; "weather" is rain and sun.',
    kind: 'WordChoice',
    override: true,
  },
  { re: /\b(weather)\s+or\s+not\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'whether'), message: 'Use "whether" (if) here; "weather" is rain and sun.', kind: 'WordChoice', override: true },
  { re: /\b(?:the|this|that|bad|good|nice|cold|hot|warm|wet|stormy|sunny|winter|summer|today's|tomorrow's)\s+(whether)\b(?!\s+(?:or|to|it|they|we|he|she|I|you)\b)/gi, group: 1, fix: (m) => keepCase(m[1]!, 'weather'), message: 'Use "weather" (rain and sun) here.', kind: 'WordChoice', override: true },
  // Verb forms.
  {
    re: new RegExp(String.raw`\b(?:has|have|had|having|hasn't|haven't|hadn't|'ve)\s+(?:(?:already|just|never|ever|not|always|recently|finally|also|still|only|all|both|nearly|almost|probably|definitely|clearly|obviously)\s+)?(${Object.keys(PARTICIPLES).join('|')})\b`, 'gi'),
    group: 1,
    fix: (m) => keepCase(m[1]!, PARTICIPLES[m[1]!.toLowerCase()]!),
    message: 'After "have", use the past participle.',
    kind: 'Grammar',
    override: true,
  },
  { re: new RegExp(String.raw`\b(?:was|were|been|being|be|is|are)\s+(${PASSIVE_OK})\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, PARTICIPLES[m[1]!.toLowerCase()]!), message: 'In the passive, use the past participle.', kind: 'Grammar', override: true },
  { re: /(?<!\b(?:[Hh]ave|[Hh]as|[Hh]ad|[Hh]aving|[Hh]aven't|[Hh]asn't|[Hh]adn't|[Aa]re|[Ii]s|[Ww]as|[Ww]ere|[Aa]m|[Gg]et|[Gg]ot|[Bb]e|[Bb]een|[Ww]ill|[Ww]ould)\s+)\b(?:I|you|he|she|we|they)\s+(seen|done)\b/gi, group: 1, fix: (m) => (m[1]!.toLowerCase() === 'seen' ? 'saw' : 'did'), message: 'Without "have", use the simple past ("saw", "did").', kind: 'Grammar', override: true },
  {
    re: /\b(?:don't|doesn't|didn't|won't|can't|cannot|couldn't|wouldn't|shouldn't|isn't|aren't|wasn't|weren't|haven't|hasn't|hadn't|never)\s+(?:(?!for\b|to\b|in\b|at\b|of\b|about\b|from\b|with\b)[a-z]+\s+)?(nobody|nothing|nowhere|no one)\b/gi,
    group: 1,
    fix: (m) => keepCase(m[1]!, { nobody: 'anybody', nothing: 'anything', nowhere: 'anywhere', 'no one': 'anyone' }[m[1]!.toLowerCase()]!),
    message: 'Double negative: use "any-" after a negative verb.',
    kind: 'Grammar',
  },
  { re: new RegExp(String.raw`\b((?:more|most)\s+(?:${DOUBLE_COMPARE}))\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, m[1]!.split(/\s+/)[1]!), message: 'Double comparison: drop "more" or "most".', kind: 'Grammar', override: true },
  // Word choice.
  { re: /\b(could|would|should|must|might)\s+(of)\b/gi, group: 2, fix: (m) => keepCase(m[2]!, 'have'), message: 'Use "have" rather than "of" after a modal verb.', kind: 'WordChoice' },
  { re: /\b(alot)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, 'a lot'), message: '"A lot" is two words.', kind: 'Spelling' },
  { re: /\b(its)\s+(?:not|been|too|to\s+(?:far|much|late|many)|a|an|the|going|raining|over|ok|okay)\b/gi, group: 1, fix: (m) => keepCase(m[1]!, "it's"), message: 'Use "it\'s" (it is or it has) here, not the possessive "its".', kind: 'WordChoice', override: true },
  { re: new RegExp(`\\b(?:is|was|are|were|be|been|it's|its|far|way|much)\\s+(to)\\s+(?:${TOO_WORDS})\\b(?=\\s*(?:[.,!?;:]|$|for|to|and|but|so)\\b|\\s*[.,!?;:]|\\s*$)`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'too'), message: 'Use "too" (excessively) here, not "to".', kind: 'WordChoice', override: true },
  { re: new RegExp(`\\b(?:${COMPARATIVES})\\b(?:\\s+[a-z']+){0,2}?\\s+(then)\\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'than'), message: 'Use "than" in comparisons, not "then".', kind: 'WordChoice' },
  { re: new RegExp(`\\b(less)\\s+(?:${COUNTABLE})\\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, 'fewer'), message: 'Use "fewer" with things you can count.', kind: 'WordChoice' },
  { re: new RegExp(`\\b(${Object.keys(PLURALS).join('|')})\\b`, 'gi'), group: 1, fix: (m) => keepCase(m[1]!, PLURALS[m[1]!.toLowerCase()]!), message: 'Irregular plural.', kind: 'Spelling', override: true },
];

/** Code-unit index -> code-point index. */
function cpIndex(text: string, unit: number): number {
  return Array.from(text.slice(0, unit)).length;
}

export function ownRules(text: string): LintHit[] {
  const out: LintHit[] = [];
  for (const r of OWN_RULES) {
    r.re.lastIndex = 0;
    for (let m = r.re.exec(text); m; m = r.re.exec(text)) {
      if (m[0].length === 0) {
        r.re.lastIndex++;
        continue;
      }
      // Group 0: the whole match after any clause start. Group -1: whichever group matched.
      const word = r.group === 0 ? m[0].replace(CLAUSE_START, '') : r.group === -1 ? m.slice(1).find((g) => g !== undefined)! : m[r.group]!;
      const fix = r.fix(m);
      if (fix === null || fix === word) continue;
      const at = m.index + m[0].lastIndexOf(word);
      const start = cpIndex(text, at);
      out.push({ start, end: start + Array.from(word).length, kind: r.kind, message: r.message, suggestions: [{ kind: 'replace', text: fix }], by: 'Argus', override: r.override });
    }
  }
  return out;
}

/**
 * Harper hits that context shows are wrong: "went there yesterday" is a place, not "their"; "their house" is a
 * possessive, not "there". Returns true for a hit to drop.
 */
export function vetoHarper(text: string, h: LintHit): boolean {
  const chars = Array.from(text);
  const word = chars.slice(h.start, h.end).join('').toLowerCase();
  const after = chars.slice(h.end, h.end + 40).join('');
  const sugg = (h.suggestions[0]?.text ?? '').toLowerCase().trim();
  // "We'll be broke by the end of the month": broke meaning out of money, not a passive.
  if (word === 'broke' && sugg === 'broken') return /^\s*(?:[.,!?;:]|$|by the end|until|again|now|and|after|because|so|for|this|right now|all the time)/i.test(after);
  // "decide weather to go": the fix is weather → whether, not "decide to weather".
  if (h.suggestions[0]?.kind === 'insert' && sugg === 'to') return /^\s+(?:weather|whether|if)\b/i.test(after);
  if (word === 'there' && sugg === 'their') return new RegExp(`^${FOLLOWS_THERE}`, 'i').test(after);
  if (word === 'their' && (sugg === 'there' || sugg === "they're")) {
    const next = /^\s+([a-z]+)/i.exec(after)?.[1]?.toLowerCase();
    return !!next && NOUN_SET.has(next);
  }
  return false;
}

// ---------- reading the question ----------

/** The text to check, from a field or a sentence such as `Check the grammar of: "Their going home."`. */
const INSTRUCTION =
  /^(?:please\s+|can you\s+|could you\s+|would you\s+|kindly\s+|i need you to\s+|help me\s+)?(?:check|correct|proofread|fix|review|find|identify|spot|list|highlight|spell[- ]?check|grammar[- ]?check|edit|are there|is there|is this|is the|does|do|tell me|what are)\b[^:\n]{0,120}?(?:grammar|spelling|spelled|spelt|errors?|mistakes?|typos?|text|sentence|paragraph|passage|correct|right|grammatical)\b[^:\n]{0,60}?(?::|\?|\.(?=\s)|\n)\s*/i;
/** A closing request after the text: "Their going home. Can you check the grammar?" */
const TRAILING = /(?:^|[.!?\n]\s*)((?:please\s+|can you\s+|could you\s+|kindly\s+)?(?:check|correct|proofread|fix|review|is (?:this|that|it) (?:correct|right|grammatical)|are there any|any (?:errors|mistakes|typos))\b[^.!?\n]{0,100}?(?:grammar|spelling|errors?|mistakes?|typos?|correct|right|grammatical)?[^.!?\n]{0,40}[.?!]?)\s*$/i;

/** The text to check, from a field or a sentence such as `Check the grammar of: "Their going home."`. */
export function textFromQuestion(raw: string): string {
  const s = raw.trim();
  // Text in double or curly quotes (the longest such span), or in backticks.
  const quoted = [...s.matchAll(/"([^"]{2,})"|“([^”]{2,})”|`([^`]{2,})`|«([^»]{2,})»/g)].map((m) => (m[1] ?? m[2] ?? m[3] ?? m[4])!.trim());
  if (quoted.length) return quoted.sort((a, b) => b.length - a.length)[0]!;
  // 'Single quoted' only right after a colon or the word "text"/"sentence", where an apostrophe can't be meant.
  const single = /(?::|\b(?:text|sentence|paragraph|phrase))\s*'(.{2,})'\s*[.?!]?\s*$/s.exec(s);
  if (single) return single[1]!.trim();
  // 'Single quotes' around several words, standing apart from the words around them.
  const apart = /(?:^|[\s(])'([^']*\s[^']*\s[^']*)'(?=$|[\s),.?!:;])/.exec(s);
  if (apart && /\b(?:grammar|spell|error|mistake|typo|correct|proofread|check)/i.test(s.replace(apart[0], ''))) return apart[1]!.trim();
  // An instruction first ("Check this sentence for errors. Their going home."), then the text.
  const m = INSTRUCTION.exec(s);
  if (m && s.length - m[0].length >= 2 && s.slice(m[0].length).trim().split(/\s+/).length >= 2) return stripTrailing(unquote(s.slice(m[0].length)));
  const colon = s.indexOf(':');
  if (colon > 0 && colon < 160 && /grammar|spell|error|mistake|typo|proofread|correct|check/i.test(s.slice(0, colon)) && s.slice(colon + 1).trim().split(/\s+/).length >= 2) {
    return stripTrailing(unquote(s.slice(colon + 1)));
  }
  return stripTrailing(unquote(s));
}

/** Drop a closing request ("Can you check the grammar?") from the end of the text, when text remains. */
function stripTrailing(t: string): string {
  const m = TRAILING.exec(t);
  if (!m) return t;
  const rest = t.slice(0, t.length - m[1]!.length).trim();
  return rest.split(/\s+/).length >= 2 ? unquote(rest) : t;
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

  /** Load Harper now (about 1 s and 200 MB) so the first real request doesn't wait for it. */
  async warm(): Promise<void> {
    await this.lint('Warm up the checker.', 'American');
  }

  private async hits(text: string, dialect: DialectName): Promise<LintHit[]> {
    const overlaps = (a: LintHit, b: LintHit) => a.start < b.end && b.start < a.end;
    let harper = (await this.lint(text, dialect)).filter((h) => !vetoHarper(text, h));
    const own: LintHit[] = [];
    for (const o of ownRules(text)) {
      const clash = harper.filter((h) => overlaps(h, o));
      if (!clash.length) own.push(o);
      else if (o.override || clash.every((h) => !h.suggestions.length)) {
        harper = harper.filter((h) => !clash.includes(h));
        own.push(o);
      }
    }
    // Overlapping hits can't all be applied, so keep one per stretch of text (the earlier, then the longer): every
    // error reported is then fixed in the corrected text.
    const all = [...harper, ...own].sort((a, b) => a.start - b.start || b.end - a.end);
    const kept: LintHit[] = [];
    for (const h of all) if (!kept.some((k) => overlaps(k, h))) kept.push(h);
    return kept;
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
    // A hit with no correction can't be fixed in the corrected text, so it is a note, not a counted error.
    const notes = hits.filter((h) => !h.suggestions.length).map((h) => ({ text: chars.slice(h.start, h.end).join(''), offset: h.start, message: h.message, found_by: h.by }));
    hits = hits.filter((h) => h.suggestions.length > 0);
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
        text_checked: text,
        corrections: errors,
        ...(notes.length ? { notes } : {}),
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

export function registerGrammarMiner(app: FastifyInstance, g: GrammarCheck, opts: { yamls: Record<string, string>; logger: Logger; now?: () => number; warm?: boolean }): void {
  if (opts.warm) {
    const t = Date.now();
    g.warm().then(
      () => opts.logger.info({ ms: Date.now() - t, rssMb: Math.round(process.memoryUsage().rss / 1e6) }, 'grammar checker loaded'),
      (err: Error) => opts.logger.error({ err: err.message }, 'grammar checker failed to load; it will retry on the first request'),
    );
  }
  const route = plainRouter(app, { logger: opts.logger, tag: 'telegraph grammar request', ratePerSec: 5, now: opts.now });
  route('/telegraph/miner/grammar', (input) => g.check(input));
  app.get('/telegraph/miner/grammar/health', async () => ({ ok: true, intents: ['GRAMMAR_SPELL_CHECK_GENERAL'], auth: 'none', checker: `Harper ${HARPER_VERSION}` }));
  serveYamls(app, GRAMMAR_YAMLS, opts.yamls);
}
