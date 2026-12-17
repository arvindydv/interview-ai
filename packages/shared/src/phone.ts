/**
 * A phone number in international (E.164) form, e.g. "+91 98765-43210" → "+919876543210", or null
 * if it isn't one. The country code is required: without it the number is ambiguous.
 */
export function normalizePhone(raw: string): string | null {
  const phone = raw.trim().replace(/[\s().-]/g, '').replace(/^00/, '+');
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) return null;
  // Most sign-ups are Indian, so catch a missing or extra digit there (mobiles are 10 digits from 6-9).
  if (phone.startsWith('+91') && !/^\+91[6-9]\d{9}$/.test(phone)) return null;
  return phone;
}

const SEP = '[ ().-]{0,2}';
/** Numbers as resumes write them. With a country code any grouping is accepted. */
const RESUME_PHONE = new RegExp(
  '(?<![\\w+/.=])(?:' +
    [
      // +91, 0091, (+91), 91 or a leading 0, then an Indian mobile.
      `\\(?(?<india>(?:\\+|00)?91|0)${SEP}(?<mobile>[6-9](?:${SEP}\\d){9})`,
      `\\(?\\+1(?<us>(?:${SEP}\\d){10})`,
      `\\(?\\+(?<intl>(?!91|1)[1-9](?:${SEP}\\d){7,14})`,
      // No country code: only the ways Indian mobiles are grouped (a US number would be 3-3-4).
      '(?<bare>[6-9]\\d{9}|[6-9]\\d{4}[ .-]\\d{5}|[6-9]\\d{3}[ .-]\\d{3}[ .-]\\d{3})',
    ].join('|') +
    ')(?![\\w@])',
  'g',
);

/**
 * The candidate's phone number from their resume's text, or null. The first number wins, since
 * contact details come first; anything from a "References" heading on belongs to someone else.
 * A mobile without a country code is taken as Indian.
 */
export function findResumePhone(text: string): string | null {
  const own = text
    .split(/^[ \t]*(?:references?|referees?)[ \t]*:?[ \t]*$/im)[0]
    .replace(/[  -  ]/g, ' ')
    .replace(/[‐-―]/g, '-')
    // Profile links and email addresses can contain digits that look like a number.
    .replace(/(?:https?:\/\/|www\.)\S+|[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\/\S*|[\w.+-]+@[\w.-]+/gi, ' | ');
  for (const { groups: g } of own.matchAll(RESUME_PHONE)) {
    const digits = (s: string) => s.replace(/\D/g, '');
    const national = g?.mobile ?? g?.bare;
    const phone = normalizePhone(
      national ? `+91${digits(national)}` : g?.us ? `+1${digits(g.us)}` : `+${digits(g?.intl ?? '')}`,
    );
    if (phone) return phone;
  }
  return null;
}
