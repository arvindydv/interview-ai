// One-off: fills resumes.phone for resumes uploaded before it existed, from the text already stored.
// No model calls. Prints counts only, never numbers or emails. Run it on the server, in the worker
// container, so resumes never leave it:
//   node dist/backfillResumePhones.js            count what would be saved
//   node dist/backfillResumePhones.js --apply    save
import { findResumePhone } from '@parakeet/shared';
import { sql } from './db.js';

const apply = process.argv.includes('--apply');
const BATCH = 200;

let after = '00000000-0000-0000-0000-000000000000';
let checked = 0;
let found = 0;
try {
  for (;;) {
    const rows = await sql<{ id: string; text: string }[]>`
      select id, text from public.resumes where phone is null and id > ${after} order by id limit ${BATCH}`;
    if (!rows.length) break;
    for (const { id, text } of rows) {
      checked++;
      const phone = findResumePhone(text);
      if (!phone) continue;
      found++;
      if (apply) await sql`update public.resumes set phone = ${phone} where id = ${id} and phone is null`;
    }
    after = rows[rows.length - 1].id;
  }
  console.log(`${checked} resumes without a phone number checked; ${found} ${apply ? 'saved' : 'would be saved (run with --apply to save)'}.`);
} finally {
  await sql.end();
}
