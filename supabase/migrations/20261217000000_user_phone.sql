-- Phone number given at sign-up, in international form (+919876543210). Not verified. Null for
-- accounts created before it was asked for, or without the sign-up form.
alter table public.users add column phone text check (phone ~ '^\+[1-9][0-9]{7,14}$');
