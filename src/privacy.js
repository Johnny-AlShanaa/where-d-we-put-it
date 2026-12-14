// Redaction and hashing so no phone number, e-mail or raw sender id leaves the server.
import crypto from 'node:crypto';

const SALT = process.env.TURNS_SALT || crypto.randomBytes(16).toString('hex');

/** Short, stable pseudonym for a sender (used in the public turns log). */
export function pseudonym(sender) {
  if (!sender) return 'unknown';
  return 'u_' + crypto.createHmac('sha256', SALT).update(String(sender)).digest('hex').slice(0, 10);
}

/** Mask e-mails, phone numbers and long digit runs; cap the length. */
export function redact(text, max = 200) {
  if (!text) return '';
  let t = String(text)
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]')
    .replace(/\b\d{5,}\b/g, '[number]');
  if (t.length > max) t = t.slice(0, max) + '...';
  return t;
}
