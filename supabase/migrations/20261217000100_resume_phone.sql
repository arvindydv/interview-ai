-- Phone number found in the resume's text (normalizePhone form, e.g. +919876543210), null if none.
-- Kept apart from users.phone, the number given at sign-up, and deleted with the resume.
alter table public.resumes add column phone text check (phone ~ '^\+[1-9][0-9]{7,14}$');
