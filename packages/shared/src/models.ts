// The models a candidate can pick for live answers (per interview, remembered as their default).

export interface AnswerModelOption {
  id: string;
  label: string;
  /** One line on what it is good for, shown under the name. */
  blurb: string;
  speed: 'fastest' | 'fast' | 'balanced' | 'slower';
  /** The model id on each provider; a provider without one can't serve it. */
  anthropic?: string;
  openrouter?: string;
}

/** 'auto' = whatever the admin console / server has set as the answer model (Claude Haiku by default). */
export const AUTO_ANSWER_MODEL = 'auto';

export const ANSWER_MODELS: AnswerModelOption[] = [
  {
    id: AUTO_ANSWER_MODEL,
    label: 'Recommended',
    blurb: 'Friday picks the best balance of speed and quality.',
    speed: 'fast',
  },
  {
    id: 'claude-haiku',
    label: 'Claude Haiku 5.5',
    blurb: 'Quickest answers. Great for HR, behavioural and most technical rounds.',
    speed: 'fast',
    anthropic: 'claude-haiku-5-5',
    openrouter: 'anthropic/claude-haiku-5.5',
  },
  {
    id: 'claude-sonnet',
    label: 'Claude Sonnet 5.5',
    blurb: 'Deeper technical answers and cross-questions. About a second slower to start.',
    speed: 'balanced',
    anthropic: 'claude-sonnet-5-5',
    openrouter: 'anthropic/claude-sonnet-5.5',
  },
  {
    id: 'claude-opus',
    label: 'Claude Opus 5.5',
    blurb: 'Strongest reasoning for system design and hard deep-dives. Slowest to start.',
    speed: 'slower',
    anthropic: 'claude-opus-5-5',
    openrouter: 'anthropic/claude-opus-5.5',
  },
  {
    id: 'gpt-oss',
    label: 'GPT-OSS 120B',
    blurb: 'Starts answering fastest, but weaker at Hinglish and at using your resume.',
    speed: 'fastest',
    openrouter: 'openai/gpt-oss-120b:nitro',
  },
];

export const answerModelOption = (id: string | null | undefined) => ANSWER_MODELS.find((m) => m.id === id);

/** Plans the admin console can give the model picker to (`current_plan` values). */
export const MODEL_PICKER_PLANS = ['free', 'monthly', 'yearly'] as const;

/** Whether a user on `plan` may pick the answer model, per the admin console. */
export const canPickModel = (settings: { modelPickerPlans: string[] }, plan: string) => settings.modelPickerPlans.includes(plan);

/** Whether the admin console offers this model ("auto" always is; an empty list offers all). */
export const modelOffered = (settings: { answerModels: string[] }, id: string) =>
  id === AUTO_ANSWER_MODEL || !settings.answerModels.length || settings.answerModels.includes(id);

/** GET /v1/models */
export interface AnswerModelsResponse {
  /** False when the admin console hasn't given the user's plan the picker: hide it. */
  canPick: boolean;
  /** The models this server can serve right now. */
  models: AnswerModelOption[];
  /** The user's default for new interviews (an id from `models`). */
  defaultModel: string;
}

/** A readable name for a provider model id (as reported with an answer), e.g. "Claude Sonnet 5.5". */
export function answerModelLabel(model: string) {
  const id = model.split('@')[0];
  const option = ANSWER_MODELS.find((m) => m.id !== AUTO_ANSWER_MODEL && (id === m.anthropic || id === m.openrouter || (m.anthropic && id.startsWith(m.anthropic))));
  return option?.label ?? id;
}
