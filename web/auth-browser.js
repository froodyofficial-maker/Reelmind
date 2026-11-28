'use strict';
/** Browser implementations of password hashing and ids (Web Crypto, PBKDF2-SHA256). */
const enc = new TextEncoder();
const hex = (buf) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, '0')).join('');
const random = (n) => hex(crypto.getRandomValues(new Uint8Array(n)));

async function derive(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password || '')), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', salt: enc.encode(salt), iterations: 150000, hash: 'SHA-256' }, key, 256));
}

async function hashPassword(password) {
  const salt = random(16);
  return `pbkdf2:${salt}:${await derive(password, salt)}`;
}

async function verifyPassword(password, stored) {
  if (!stored) return true;
  const [kind, salt, hash] = stored.split(':');
  if (kind !== 'pbkdf2') return false;
  const test = await derive(password, salt);
  let diff = test.length ^ hash.length;
  for (let i = 0; i < Math.min(test.length, hash.length); i++) diff |= test.charCodeAt(i) ^ hash.charCodeAt(i);
  return diff === 0;
}

module.exports = { hashPassword, verifyPassword, newId: () => random(6), newToken: () => random(24) };
