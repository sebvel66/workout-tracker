// api/_models.js — Allowlist of AI models the user may select per bucket
// (Coach / Plan flows / Analyze). Server-side ESM copy; the browser
// globals copy lives at js/models.js and MUST be kept in sync byte-for-
// byte in the data sections (only the module wrapper differs).
//
// When Anthropic ships a new model: add a row to AVAILABLE_MODELS in
// BOTH files, then redeploy. Optionally retire an older entry by
// deleting its row — users with that model selected fall back to the
// bucket default automatically (resolveModel below).

// Current generation only (v3.12.0). Every row runs ADAPTIVE THINKING (on by
// default, can't be disabled on Opus 5.6 / 5.5 / Sonnet 5.6 / Fable 5.2) and REJECTS
// temperature/top_p/top_k — supportsTemperature:false omits the field.
// forcedToolChoice:false = tool_choice {type:'any'|'tool'} returns a 400 on
// that model (Fable 5.2 / Opus 5.6 / Opus 5.5 / Sonnet 5.6); callers steer with a
// prompt instead. fallbacks:true = send the server-side refusal fallback.
// Older models were retired here; MODEL_ALIASES upgrades saved ids.
export const AVAILABLE_MODELS = [
  { id: 'claude-fable-5-2',  label: 'Fable 5.2',  tier: 'frontier',     supportsTemperature: false, forcedToolChoice: false, fallbacks: true },
  { id: 'claude-opus-5-6',   label: 'Opus 5.6',   tier: 'most capable', supportsTemperature: false, forcedToolChoice: false, fallbacks: true },
  { id: 'claude-opus-5-5',   label: 'Opus 5.5',   tier: 'capable',      supportsTemperature: false, forcedToolChoice: false, fallbacks: true },
  { id: 'claude-sonnet-5-6', label: 'Sonnet 5.6', tier: 'balanced',     supportsTemperature: false, forcedToolChoice: false, fallbacks: true },
  { id: 'claude-haiku-5-5',  label: 'Haiku 5.5',  tier: 'fast',         supportsTemperature: false, forcedToolChoice: true,  fallbacks: false },
];

export const DEFAULT_MODELS = {
  coach:   'claude-haiku-5-5',
  plan:    'claude-opus-5-5',
  analyze: 'claude-opus-5-5',
};

// MODEL_ALIASES: retired model ids that should silently upgrade to a current
// model instead of falling back to the bucket default. When you remove a row
// from AVAILABLE_MODELS, add an entry here pointing the old id at its successor
// so users with the old id saved in their coaching_profile land on the new
// model rather than the generic default. Resolved before the allowlist check.
export const MODEL_ALIASES = {
  'claude-opus-4-7':           'claude-opus-5-5',
  'claude-opus-4-8':           'claude-opus-5-5',
  'claude-opus-5':             'claude-opus-5-5',
  'claude-sonnet-4-6':         'claude-sonnet-5-6',
  'claude-sonnet-5':           'claude-sonnet-5-6',
  'claude-sonnet-5-5':         'claude-sonnet-5-6',
  'claude-haiku-4-5':          'claude-haiku-5-5',
  'claude-haiku-4-5-20251001': 'claude-haiku-5-5',
  'claude-fable-5':            'claude-fable-5-2',
  'claude-fable-5-1':          'claude-fable-5-2',
};

// resolveModel: upgrade requestedId through MODEL_ALIASES, then return it if
// it's in AVAILABLE_MODELS, else fall back to the bucket's default. Falsy /
// unknown input always falls back. Used both server-side (validation) and
// client-side (load-time resolution before the dropdown render).
export function resolveModel(requestedId, bucket) {
  const id = (requestedId && MODEL_ALIASES[requestedId]) || requestedId;
  if (id && AVAILABLE_MODELS.some(function(m) { return m.id === id; })) {
    return id;
  }
  return DEFAULT_MODELS[bucket];
}

// modelSupportsTemperature: gate the optional `temperature` field per model
// (v3.2.1). Anthropic deprecated `temperature` on Opus 4.7/4.8 — the API
// returns 400 invalid_request_error if it's included. Same is true for
// `top_p`, `top_k`, and `thinking: { type: 'enabled', budget_tokens }` on
// the same models; if a future code path adds any of those, gate them on
// the same flag (or add per-parameter flags). Default = supports.
export function modelSupportsTemperature(modelId) {
  const entry = AVAILABLE_MODELS.find(function(m) { return m.id === modelId; });
  return entry ? entry.supportsTemperature !== false : true;
}

function _modelEntry(modelId) {
  return AVAILABLE_MODELS.find(function(m) { return m.id === modelId; }) || null;
}

// modelSupportsForcedToolChoice: false on models that 400 on tool_choice
// {type:'any'} / {type:'tool'} (Fable 5.2, Opus 5.5, Sonnet 5.5). Unknown
// ids default to false — sending auto is always safe.
export function modelSupportsForcedToolChoice(modelId) {
  const entry = _modelEntry(modelId);
  return !!(entry && entry.forcedToolChoice);
}

// requestExtras: per-model additions to every Messages request. On models
// with fallbacks:true, opts into the server-side refusal fallback: if the
// model's safety classifier declines, the API re-runs the request on a
// fallback model inside the same call instead of returning an empty
// refusal. Returns { headers, body } to spread into the fetch.
export function requestExtras(modelId) {
  const entry = _modelEntry(modelId);
  if (entry && entry.fallbacks) {
    return {
      headers: { 'anthropic-beta': 'server-side-fallback-2026-07-01' },
      body: { fallbacks: 'default' },
    };
  }
  return { headers: {}, body: {} };
}
