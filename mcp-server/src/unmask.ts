// The way back from masked output. The model only ever sees secrets masked, and may send
// such values back in a change: before anything is written, each masked value is replaced
// with the real one the server holds. A masked value that does not clearly stand for one
// stops the change, so a mask is never saved as if it were the secret.

import { hasMaskedPart, replaceAddresses } from './url-secrets.ts';
import { clone, deepEqual, isPlainObject, isSecretKey, redactDeep, redactSecrets } from './util.ts';

const HELP =
  'Secrets are only masked in tool output. Leave this setting out of the change to keep it, or send the complete real ' +
  'value. A masked value is filled in only when everything outside the masked parts is unchanged. Nothing was written.';

export class MaskedSecretError extends Error {
  constructor(reason: string) {
    super(`${reason} ${HELP}`);
    this.name = 'MaskedSecretError';
  }
}

const unknownMask = (): MaskedSecretError =>
  new MaskedSecretError('A value holds a masked secret ("****" or "abcd…wxyz") that matches no current setting.');

/** For each masked form, the real values it can stand for. */
type Originals = Map<string, Set<string>>;

interface Known {
  originals: Originals;
  /** Every string and address the server holds now. */
  real: Set<string>;
}

function collect(current: unknown): Known {
  const known: Known = { originals: new Map(), real: new Set() };
  const remember = (masked: string, original: string): void => {
    if (masked === original) return;
    const set = known.originals.get(masked) ?? new Set<string>();
    known.originals.set(masked, set.add(original));
  };
  const walk = (value: unknown, key: string, depth: number): void => {
    if (depth > 40) return;
    if (typeof value === 'string') {
      known.real.add(value);
      remember(redactDeep(value, key) as string, value);
      if (isSecretKey(key)) return;
      replaceAddresses(value, (address) => {
        known.real.add(address);
        remember(redactSecrets(address), address);
        return address;
      });
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, '', depth + 1);
    } else if (isPlainObject(value)) {
      for (const [name, item] of Object.entries(value)) walk(item, name, depth + 1);
    }
  };
  walk(current, '', 0);
  return known;
}

function onlyOriginal(known: Known, masked: string): string | undefined {
  const found = known.originals.get(masked);
  if (!found) return undefined;
  if (found.size > 1) {
    throw new MaskedSecretError('Several current settings look the same when masked, so it is unclear which secret is meant.');
  }
  return [...found][0];
}

function restoreString(value: string, key: string, known: Known): string {
  if (known.real.has(value)) return value;
  const whole = onlyOriginal(known, value);
  if (whole !== undefined) return whole;
  if (isSecretKey(key)) {
    if (redactDeep(value, key) === value && /…|^\*{4}$/.test(value)) throw unknownMask();
    return value;
  }
  // A longer text, such as CSS or a list in one string: restore it address by address.
  const restored = replaceAddresses(value, (address) => {
    if (known.real.has(address)) return address;
    const original = onlyOriginal(known, address);
    if (original !== undefined) return original;
    if (hasMaskedPart(address)) throw unknownMask();
    return address;
  });
  if (/\b(?:token|api_?key|access_?token)"?\s*[=:]\s*"(?:\*{4}|[^"…]{4}…[^"…]{4})"/i.test(restored)) throw unknownMask();
  return restored;
}

function findKey(object: Record<string, unknown>, key: string): string {
  if (Object.hasOwn(object, key)) return key;
  const lower = key.toLowerCase();
  return Object.keys(object).find((candidate) => candidate.toLowerCase() === lower) ?? key;
}

/**
 * Returns `value` (a patch, a whole configuration or a request body) with every masked
 * secret replaced by the real one from `current`. Pass undefined as `current` where there
 * is nothing to restore from: then any masked secret is refused.
 * @throws MaskedSecretError
 */
export function restoreMasked(value: unknown, current: unknown): unknown {
  const known = collect(current);
  const walk = (next: unknown, here: unknown, key: string, depth: number): unknown => {
    if (depth > 40) return next;
    // Unchanged, as it is or as it was shown: keep what the server has. This also covers
    // lists whose entries look the same when masked.
    if (here !== undefined) {
      if (deepEqual(next, here)) return clone(next);
      if (deepEqual(next, redactDeep(here, key))) return clone(here);
    }
    if (typeof next === 'string') return restoreString(next, key, known);
    if (Array.isArray(next)) {
      // Entries may have moved, so an entry is matched by its content, never by its position.
      const entries = Array.isArray(here) ? here : [];
      return next.map((item) => {
        const matches = entries.filter((entry) => deepEqual(item, entry) || deepEqual(item, redactDeep(entry)));
        const first = matches[0];
        if (first !== undefined && matches.every((match) => deepEqual(match, first))) return clone(first);
        return walk(item, undefined, '', depth + 1);
      });
    }
    if (isPlainObject(next)) {
      const object = isPlainObject(here) ? here : {};
      return Object.fromEntries(
        Object.entries(next).map(([name, item]) => [name, walk(item, object[findKey(object, name)], name, depth + 1)]),
      );
    }
    return next;
  };
  return walk(value, current, '', 0);
}
