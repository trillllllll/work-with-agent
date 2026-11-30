// Ephemeral, in-memory credentials. Nothing is persisted; restarting the gateway revokes everything.
//
// Pairing code: one active at a time, 10 Crockford-base32 chars (50 bits), single use, short TTL,
// invalidated after a few wrong guesses. It is shown only on the Mac's interactive terminal.
// Session: 256-bit random token in a __Host- cookie; only its SHA-256 is kept in memory.
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CODE_LEN = 10;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

const sha = (s) => createHash('sha256').update(s, 'utf8').digest();

function normalizeCode(input) {
  return String(input ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export function createAuth({ now = Date.now, pairingTtlMs = 5 * 60_000, sessionTtlMs = 8 * 3_600_000, maxCodeAttempts = 5, maxSessions = 8 } = {}) {
  let pending = null; // { hash, expiresAt, attemptsLeft }
  const sessions = new Map(); // sha256(token) hex -> { expiresAt }

  function prune() {
    const t = now();
    for (const [k, s] of sessions) if (t >= s.expiresAt) sessions.delete(k);
  }

  return {
    sessionTtlMs,

    issuePairingCode() {
      let raw = '';
      for (let i = 0; i < CODE_LEN; i++) raw += ALPHABET[randomInt(ALPHABET.length)];
      pending = { hash: sha(raw), expiresAt: now() + pairingTtlMs, attemptsLeft: maxCodeAttempts };
      return `${raw.slice(0, 5)}-${raw.slice(5)}`;
    },

    /** Returns a new session token, or null. Every failed attempt counts against the active code. */
    redeem(input) {
      if (!pending) return null;
      if (now() >= pending.expiresAt) {
        pending = null;
        return null;
      }
      const norm = normalizeCode(input);
      const ok = norm.length === CODE_LEN && timingSafeEqual(sha(norm), pending.hash);
      if (!ok) {
        pending.attemptsLeft -= 1;
        if (pending.attemptsLeft <= 0) pending = null;
        return null;
      }
      pending = null;
      prune();
      while (sessions.size >= maxSessions) sessions.delete(sessions.keys().next().value);
      const token = randomBytes(32).toString('base64url');
      sessions.set(sha(token).toString('hex'), { expiresAt: now() + sessionTtlMs });
      return token;
    },

    verify(token) {
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
      const key = sha(token).toString('hex');
      const s = sessions.get(key);
      if (!s) return false;
      if (now() >= s.expiresAt) {
        sessions.delete(key);
        return false;
      }
      return true;
    },

    revoke(token) {
      if (typeof token === 'string' && TOKEN_RE.test(token)) sessions.delete(sha(token).toString('hex'));
    },

    revokeAll() {
      sessions.clear();
      pending = null;
    },
  };
}
