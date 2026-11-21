/* ===========================================================================
   Several free AI providers per task, tried in order.

   Every free tier is a quota — Groq's is about 1,000 requests a day per
   model, Gemini's is smaller and changes without notice — and one provider
   running dry used to stop photo reading until the next day. A CHAIN puts
   more than one behind each task: the first that is not out of allowance
   answers, and the next takes over when it refuses or fails.

   Each task keeps its own chain, because the best free model differs by job:

     photos  (IMPORT_AI)  a vision model — reading a receipt
     voice   (VOICE_AI)   speech → English — Whisper, or Gemini, which hears
                          Malayalam well
     entry   (ENTRY_AI)   a short sentence → fields, only for what the
                          offline parser could not read

   THE FIRST LINK is whatever the existing settings already describe
   (IMPORT_AI=openai-compatible + IMPORT_AI_BASE_URL …), so nothing that works
   today changes. MORE LINKS come from `<TASK>_FALLBACKS`, a comma-separated
   list of `provider:model`:

     IMPORT_AI_FALLBACKS=gemini:gemini-flash-lite-latest, openrouter:some/vision-model:free

   The model id is everything after the FIRST colon, so OpenRouter's ":free"
   ids survive. Each provider's key comes from its own variable (GROQ_API_KEY,
   GEMINI_API_KEY, OPENROUTER_API_KEY …); a link whose key is not set is left
   out rather than failing at the moment it is needed. A provider whose
   address is the same as the first link's reuses that link's key, so an
   existing Groq key in IMPORT_AI_KEY also serves a Groq fallback.

   With no `_FALLBACKS` set, a task that is already on gets Gemini Flash-Lite
   as its backup when GEMINI_API_KEY is present. A task that is off stays off —
   switching photo reading on would switch on entries being added from
   photos, and that is the owner's decision, never a side effect of a key.

   Pure: the environment is passed in, so the tests can build chains without
   touching process.env.
   =========================================================================== */

export type Wire = 'openai' | 'gemini' | 'anthropic';

export type Link = {
  /** Short provider name for people: "Groq", "Gemini". */
  name: string;
  wire: Wire;
  /** For the openai wire: the API root, e.g. https://api.groq.com/openai/v1. */
  baseUrl: string;
  apiKey: string;
  model: string;
  /** "api.groq.com (model)" / "Gemini (model)" — also the key its allowance is kept under. */
  label: string;
};

export type Task = 'entry' | 'vision' | 'voice';

type Env = Record<string, string | undefined>;

type Preset = { name: string; wire: Wire; baseUrl: string; keyEnv: string | null };

export const PRESETS: Record<string, Preset> = {
  groq: { name: 'Groq', wire: 'openai', baseUrl: 'https://api.groq.com/openai/v1', keyEnv: 'GROQ_API_KEY' },
  gemini: { name: 'Gemini', wire: 'gemini', baseUrl: '', keyEnv: 'GEMINI_API_KEY' },
  openrouter: { name: 'OpenRouter', wire: 'openai', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY' },
  mistral: { name: 'Mistral', wire: 'openai', baseUrl: 'https://api.mistral.ai/v1', keyEnv: 'MISTRAL_API_KEY' },
  cerebras: { name: 'Cerebras', wire: 'openai', baseUrl: 'https://api.cerebras.ai/v1', keyEnv: 'CEREBRAS_API_KEY' },
  ollama: { name: 'Ollama', wire: 'openai', baseUrl: 'http://localhost:11434/v1', keyEnv: null },
  anthropic: { name: 'Claude', wire: 'anthropic', baseUrl: '', keyEnv: 'ANTHROPIC_API_KEY' },
};

/** The backup each task gets from a Gemini key alone. A `-latest` alias, so
    a retired version does not quietly break it (gemini-2.5-flash already
    refuses new keys). Flash-Lite, not Flash: tested 21 Nov 2026 on a receipt
    and a spoken entry, it read both correctly in under two seconds, while
    Flash took 16–35s or answered "high demand" — a backup must answer. */
const GEMINI_DEFAULT: Record<Task, string> = {
  vision: 'gemini-flash-lite-latest',
  voice: 'gemini-flash-lite-latest',
  entry: 'gemini-flash-lite-latest',
};

/** When a task's FIRST provider is Gemini and no model is named. */
const GEMINI_PRIMARY = 'gemini-flash-lite-latest';

const PREFIX: Record<Task, string> = { entry: 'ENTRY_AI', vision: 'IMPORT_AI', voice: 'VOICE_AI' };

const trimUrl = (u: string) => u.replace(/\/+$/, '');

function host(url: string): string {
  try { return new URL(url).hostname; } catch { return url; }
}

export function labelFor(wire: Wire, baseUrl: string, model: string): string {
  if (wire === 'gemini') return `Gemini (${model})`;
  if (wire === 'anthropic') return `Claude (${model})`;
  return `${host(baseUrl)} (${model})`;
}

/** A readable name for an OpenAI-shaped address: a known provider's, or its host. */
function nameForUrl(baseUrl: string): string {
  const h = host(baseUrl);
  const known = Object.values(PRESETS).find((p) => p.baseUrl && host(p.baseUrl) === h);
  return known?.name ?? h;
}

function link(wire: Wire, baseUrl: string, apiKey: string, model: string, name?: string): Link {
  return {
    name: name ?? (wire === 'gemini' ? 'Gemini' : wire === 'anthropic' ? 'Claude' : nameForUrl(baseUrl)),
    wire,
    baseUrl: trimUrl(baseUrl),
    apiKey,
    model,
    label: labelFor(wire, baseUrl, model),
  };
}

/** The first link, from the settings that existed before chains did. */
function primary(task: Task, env: Env, vision: Link | null): Link | null {
  if (task === 'voice') {
    // Voice borrows the photo provider's address and key unless told otherwise.
    const fromVision = vision?.wire === 'openai' ? vision : null;
    const baseUrl = trimUrl(env.VOICE_AI_BASE_URL || fromVision?.baseUrl || '');
    if (!baseUrl) return null;
    const apiKey = env.VOICE_AI_KEY || fromVision?.apiKey || '';
    return link('openai', baseUrl, apiKey, env.VOICE_AI_MODEL || 'whisper-large-v3');
  }

  const p = PREFIX[task];
  const requested = (env[p] ?? '').trim().toLowerCase();
  if (requested === 'openai-compatible') {
    const baseUrl = env[`${p}_BASE_URL`];
    const model = env[`${p}_MODEL`] ?? '';
    if (baseUrl && model) return link('openai', baseUrl, env[`${p}_KEY`] ?? '', model);
  }
  if (requested === 'gemini' && env.GEMINI_API_KEY) {
    return link('gemini', '', env.GEMINI_API_KEY, env[`${p}_MODEL`] || GEMINI_PRIMARY);
  }
  if (requested === 'anthropic' && env.ANTHROPIC_API_KEY) {
    return link('anthropic', '', env.ANTHROPIC_API_KEY, env[`${p}_MODEL`] ?? 'claude-opus-5');
  }
  return null;
}

/**
 * `"groq:model-a, gemini:gemini-flash-latest"` → links, in order. An unknown
 * provider or one whose key is not set is skipped, not an error: a backup that
 * cannot work should not stop the one that can.
 */
export function parseFallbacks(spec: string, env: Env, first: Link | null): Link[] {
  const out: Link[] = [];
  for (const part of spec.split(',')) {
    const item = part.trim();
    const colon = item.indexOf(':');
    if (colon <= 0) continue;
    const preset = PRESETS[item.slice(0, colon).trim().toLowerCase()];
    const model = item.slice(colon + 1).trim();
    if (!preset || !model) continue;
    const sameAddress = first?.wire === preset.wire && preset.baseUrl !== ''
      && host(first.baseUrl) === host(preset.baseUrl);
    const apiKey = (preset.keyEnv ? env[preset.keyEnv] : '') || (sameAddress ? first!.apiKey : '') || '';
    if (preset.keyEnv && !apiKey) continue;
    out.push(link(preset.wire, preset.baseUrl, apiKey, model, preset.name));
  }
  return out;
}

/**
 * The providers for one task, best first. Empty means the task is off.
 * Voice cannot use Claude (it takes no audio), so it is dropped there.
 */
export function chainFor(task: Task, env: Env = process.env): Link[] {
  if (task === 'voice' && (env.VOICE_AI ?? '').trim().toLowerCase() === 'off') return [];
  if ((env[PREFIX[task]] ?? '').trim().toLowerCase() === 'off' && task !== 'voice') {
    // Explicitly off: no chain at all, fallbacks included.
    return [];
  }

  const vision = task === 'voice' ? primary('vision', env, null) : null;
  const first = primary(task, env, vision);

  const spec = env[`${PREFIX[task]}_FALLBACKS`];
  let rest: Link[];
  if (spec !== undefined && spec.trim() !== '') {
    rest = parseFallbacks(spec, env, first);
  } else {
    // Defaults extend a task that is already on; they never switch one on.
    const on = first !== null || (task === 'voice' && chainFor('vision', env).length > 0);
    rest = on && env.GEMINI_API_KEY ? [link('gemini', '', env.GEMINI_API_KEY, GEMINI_DEFAULT[task])] : [];
  }

  const all = [...(first ? [first] : []), ...rest].filter((l) => task !== 'voice' || l.wire !== 'anthropic');
  const seen = new Set<string>();
  return all.filter((l) => (seen.has(l.label) ? false : (seen.add(l.label), true)));
}

/** "Groq → Gemini", for the screen. */
export function chainLabel(links: Link[]): string {
  return links.map((l) => `${l.name} (${l.model})`).join(' → ');
}
