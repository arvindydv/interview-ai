-- The model live answers use, picked per interview ('' = the user's default), and the user's default
-- for new interviews ('' = Friday's recommended model). Values are ids from ANSWER_MODELS
-- (packages/shared/src/models.ts); the API validates them.
alter table public.interview_sessions add column answer_model text not null default '';
alter table public.users add column answer_model text not null default '';
