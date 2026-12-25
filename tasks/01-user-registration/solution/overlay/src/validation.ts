export interface FieldDetail {
  field: string;
  reason: string;
}

export interface RegistrationInput {
  name: string;
  email: string;
  password: string;
}

export type RegistrationValidation =
  | { ok: true; value: RegistrationInput; details: [] }
  | { ok: false; value: null; details: FieldDetail[] };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function validateRegistration(body: unknown): RegistrationValidation {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return { ok: false, value: null, details: [{ field: 'body', reason: 'must be a JSON object' }] };
  }
  const input = body as Record<string, unknown>;
  const details: FieldDetail[] = [];

  let name = '';
  if (typeof input.name !== 'string') details.push({ field: 'name', reason: 'must be a string' });
  else {
    name = input.name.trim();
    if (name.length < 1 || name.length > 50) details.push({ field: 'name', reason: 'must be 1-50 characters after trimming' });
  }

  let email = '';
  if (typeof input.email !== 'string') details.push({ field: 'email', reason: 'must be a string' });
  else {
    email = input.email.trim().toLowerCase();
    if (email.length === 0 || email.length > 254 || !EMAIL_PATTERN.test(email)) {
      details.push({ field: 'email', reason: 'must be a valid email address of at most 254 characters' });
    }
  }

  let password = '';
  if (typeof input.password !== 'string') details.push({ field: 'password', reason: 'must be a string' });
  else {
    password = input.password;
    if (password.length < 8 || password.length > 72) {
      details.push({ field: 'password', reason: 'must be 8-72 characters' });
    } else if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
      details.push({ field: 'password', reason: 'must contain at least one letter and one digit' });
    }
  }

  if (details.length > 0) return { ok: false, value: null, details };
  return { ok: true, value: { name, email, password }, details: [] };
}