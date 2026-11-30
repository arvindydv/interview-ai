import { existsSync } from 'node:fs';
import { z } from 'zod';

if (existsSync('.env')) process.loadEnvFile('.env');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(4000),
  HOST: z.string().default('0.0.0.0'),
  CORS_ORIGINS: z.string().default('http://localhost:3100'),
  SUPABASE_URL: z.url(),
  // Only needed if the Supabase project still signs tokens with the legacy shared secret (HS256).
  SUPABASE_JWT_SECRET: z.string().optional(),
  DATABASE_URL: z.url(),
  REDIS_URL: z.url(),
  // LLM. Model ids with a "/" (e.g. openai/gpt-oss-120b:nitro) go through OpenRouter; claude-* ids go
  // straight to the Claude API. With neither key set, the live channel streams a labelled sample.
  ANTHROPIC_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  /** Text questions: fast tier (spec C4). Default depends on which key is set (lib/llm.ts). */
  LLM_FAST_MODEL: z.string().optional(),
  /** Screenshot questions: vision / strong tier (spec D3). */
  LLM_VISION_MODEL: z.string().optional(),
  /** The practice interviewer's turns. Default: the fastest available (lib/interviewer.ts). */
  LLM_INTERVIEWER_MODEL: z.string().optional(),
  /**
   * Live answers: retried once on this model when the main one fails or stalls before its first word.
   * Default: the other provider's fast model, when its key is set (lib/llm.ts).
   */
  LLM_FALLBACK_MODEL: z.string().optional(),

  // Live transcription: Deepgram Flux (turn-based streaming STT). Without a key, only typed and
  // screenshot questions work.
  DEEPGRAM_API_KEY: z.string().optional(),
  /**
   * flux-general-multi (default: English, Hindi and mixed Hinglish in one stream) or flux-general-en
   * (English only; Hindi or Hinglish questions come out garbled and go unanswered).
   */
  DEEPGRAM_MODEL: z.string().default('flux-general-multi'),
  /** Languages to expect, comma-separated (flux-general-multi only). Hindi + English covers Hinglish. */
  DEEPGRAM_LANGUAGE_HINTS: z.string().default('en,hi'),
  // Voice that reads practice questions aloud (Deepgram Aura text-to-speech).
  DEEPGRAM_TTS_MODEL: z.string().default('aura-2-thalia-en'),
  /** Confidence needed to end a turn (0.5–0.9). Higher waits longer before answering. */
  DEEPGRAM_EOT_THRESHOLD: z.coerce.number().min(0.5).max(0.9).default(0.7),
  /**
   * Confidence at which an answer starts speculatively, before the turn is confirmed (0.3–0.9).
   * Lower starts sooner; a speculative answer for a question that turns out unfinished is discarded.
   */
  DEEPGRAM_EAGER_EOT_THRESHOLD: z.coerce.number().min(0.3).max(0.9).default(0.4),
  /**
   * A turn ends after this much silence even if the model is unsure. Interviewers often stop for two
   * seconds mid-question to think; 3 s lets them carry on without the question being cut in half. It
   * costs little: a confident end of turn comes sooner, and a speculative answer is usually already
   * streaming by then.
   */
  DEEPGRAM_EOT_TIMEOUT_MS: z.coerce.number().int().min(500).max(10000).default(3000),
  /**
   * Behind a reverse proxy (deploy/Caddyfile), how many hops to trust for the client IP
   * (X-Forwarded-For). 0 = use the socket address. Wrong here means every user shares one IP.
   */
  TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
  /** Mixed into stored machine and network hashes (lib/freeTrial.ts). Changing it forgets every free-trial claim. */
  DEVICE_ID_PEPPER: z.string().optional(),
  /** Public website URL, used for links in emails. */
  APP_URL: z.url().default('http://localhost:3100'),

  // Admin console (apps/admin). /admin/* is disabled until all three are set.
  ADMIN_EMAIL: z.string().optional(),
  ADMIN_PASSWORD: z.string().optional(),
  /** Signs admin session tokens. Changing it signs every admin out. */
  ADMIN_JWT_SECRET: z.string().optional(),
  ADMIN_SESSION_HOURS: z.coerce.number().default(12),

  // Payments: Razorpay (Dashboard → Account & Settings → API Keys). /v1/billing checkout is disabled
  // until the key id and secret are set. Use rzp_test_ keys outside production.
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  /** Secret entered when creating the webhook (Dashboard → Webhooks). Without it, /v1/billing/webhook is off. */
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),

  // Meta Conversions API (lib/metaCapi.ts): server-side Purchase events for the website's Meta Pixel.
  // Off until both are set. The token comes from Events Manager → the pixel → Settings → Conversions API.
  META_PIXEL_ID: z.string().regex(/^\d{5,20}$/).optional(),
  META_CAPI_ACCESS_TOKEN: z.string().optional(),
  /** Events Manager → Test events code (TEST…), to see server events there while verifying. Unset in production. */
  META_CAPI_TEST_EVENT_CODE: z.string().optional(),
});

// Empty values in .env mean "not set".
export const env = schema.parse(Object.fromEntries(Object.entries(process.env).filter(([, v]) => v !== '')));
