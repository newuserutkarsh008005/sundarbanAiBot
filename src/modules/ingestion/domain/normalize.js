/**
 * Two normalizations:
 *  - storage: light, content-preserving (what is written to the database);
 *  - fingerprint: aggressive canonical form used only for hashing.
 * Marks are handled as integer hundredths and weights as integer thousandths
 * so no floating-point arithmetic is ever used for totals.
 */

/** Storage normalization: Unicode NFC, LF line endings, trimmed. Internal whitespace kept. */
export function normalizeText(value) {
  return value.normalize('NFC').replace(/\r\n?/g, '\n').trim();
}

/** Like normalizeText, but undefined/empty become undefined. */
export function normalizeOptionalText(value) {
  if (value === undefined || value === null) return undefined;
  const text = normalizeText(value);
  return text === '' ? undefined : text;
}

/** Fingerprint normalization: NFKC, lowercase, whitespace collapsed to one space. */
export function fingerprintText(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export const toHundredths = (value) => Math.round(value * 100);
export const toThousandths = (value) => Math.round(value * 1000);

function toFixedString(integer, scale) {
  const unit = 10 ** scale;
  const abs = Math.abs(integer);
  const whole = Math.floor(abs / unit);
  const fraction = String(abs % unit).padStart(scale, '0');
  return `${integer < 0 ? '-' : ''}${whole}.${fraction}`;
}

/** 1450 → "14.50" (exact; no float formatting). */
export const hundredthsToDecimal = (hundredths) => toFixedString(hundredths, 2);
/** 600 → "0.600" */
export const thousandthsToDecimal = (thousandths) => toFixedString(thousandths, 3);

const EXAM_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/;

/**
 * Parses "YYYY-MM-DD" | "YYYY-MM" | "YYYY". Precision is derived from the format;
 * shorter forms are stored as the first day of the month / year.
 * @returns {{ date: Date, precision: 'DAY'|'MONTH'|'YEAR', iso: string } | null}
 */
export function parseExamDate(value) {
  const match = EXAM_DATE.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = match[2] ? Number(match[2]) : 1;
  const day = match[3] ? Number(match[3]) : 1;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  const precision = match[3] ? 'DAY' : match[2] ? 'MONTH' : 'YEAR';
  return { date, precision, iso: date.toISOString().slice(0, 10) };
}
