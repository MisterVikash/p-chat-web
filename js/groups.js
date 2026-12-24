/**
 * P-Chat groups: one AES-256 key per group, history kept as ciphertext.
 *
 * Why a group key rather than the pairwise sessions used for 1-to-1: a new
 * member has to be able to read what was said before they joined, and the
 * server keeps that history. The server must not be able to read it, so the
 * history is encrypted with a key only members hold, and the key is handed over
 * inside an ordinary sealed 1-to-1 envelope.
 *
 * What that buys and what it costs, honestly:
 *  - The server stores ciphertext only. It cannot read a group message.
 *  - When someone leaves, the key is rotated, so what is said afterwards is
 *    closed to them. What they already had stays on their device: no scheme can
 *    take that back, and pretending otherwise would be a lie.
 *
 * This module only does keys and bytes. The screen and the network live in
 * app.js, which keeps the same rule as the rest of the app: every state change
 * is announced, and nothing is reachable only by gesture.
 */

import { fromBase64, toBase64 } from './crypto.js';

/** A control message carries a group key. It never appears in a chat log. */
export const GROUP_CONTROL_PREFIX = '\u0001PCG1\u0001';

export function isGroupControl(text) {
  return typeof text === 'string' && text.startsWith(GROUP_CONTROL_PREFIX);
}

function encodeControl(payload) {
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  return `${GROUP_CONTROL_PREFIX}${toBase64(bytes)}`;
}

export function decodeControl(text) {
  if (!isGroupControl(text)) return null;
  try {
    const bytes = fromBase64(text.slice(GROUP_CONTROL_PREFIX.length));
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}

export function keyControl({ groupId, name, members, key }) {
  return encodeControl({ kind: 'group-key', groupId, name, members, key });
}

/** A fresh 256-bit group key, base64. */
export function createGroupKey() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return toBase64(raw);
}

async function importKey(keyBase64, usage) {
  return crypto.subtle.importKey('raw', fromBase64(keyBase64), 'AES-GCM', false, [usage]);
}

/** Encrypts one text message for a group. Returns base64 iv and ciphertext. */
export async function sealGroupText(keyBase64, text) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await importKey(keyBase64, 'encrypt');
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, bytes),
  );
  return { iv: toBase64(iv), ciphertext: toBase64(ciphertext) };
}

/** Decrypts one stored group message. Throws when the key does not fit. */
export async function openGroupText(keyBase64, ivBase64, ciphertextBase64) {
  const key = await importKey(keyBase64, 'decrypt');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(ivBase64) },
    key,
    fromBase64(ciphertextBase64),
  );
  return new TextDecoder().decode(plain);
}
