/**
 * P-Chat groups: a small keyring per group, history kept as ciphertext.
 *
 * Why a group key rather than the pairwise sessions used for 1-to-1: a new
 * member has to be able to read what was said before they joined, and the
 * server keeps that history. The server must not be able to read it, so the
 * history is encrypted with keys only members hold, and those keys travel
 * inside an ordinary sealed 1-to-1 envelope.
 *
 * The keyring is a list of epochs. Every message names the epoch it was sealed
 * with, so an old message stays readable after a rotation. Adding a member hands
 * them the whole keyring, which is what lets them read the history. Removing a
 * member rotates the keyring: the remaining members get the new one, and what is
 * said afterwards is closed to the person who left.
 *
 * What that buys and what it costs, honestly:
 *  - The server stores ciphertext only. It cannot read a group message.
 *  - Someone who leaves keeps the keys they already had, so they keep whatever
 *    they had already downloaded. No scheme can take that back, and pretending
 *    otherwise would be a lie.
 *
 * This module only does keys and bytes. The screen and the network live in
 * app.js, which keeps the same rule as the rest of the app: every state change
 * is announced, and nothing is reachable only by gesture.
 */

import { fromBase64, toBase64 } from './crypto.js';

/** A control message carries group keys. It never appears in a chat log. */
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

/** The message a member sends to another member to hand over the keyring. */
export function keyControl({ groupId, name, members, createdBy, keyring }) {
  return encodeControl({ kind: 'group-key', groupId, name, members, createdBy, keyring });
}

/** One group message, already sealed with the group key, handed to each member. */
export function messageControl(entry) {
  return encodeControl({
    kind: 'group-msg',
    groupId: entry.groupId,
    id: entry.id,
    iv: entry.iv,
    ciphertext: entry.ciphertext,
    senderAccountId: entry.senderAccountId,
    createdAt: entry.createdAt,
  });
}

/** "Send me the group history I am missing, from this message on." */
export function historyRequestControl({ groupId, after }) {
  return encodeControl({ kind: 'history-req', groupId, after: after || null });
}

/** A batch of history, oldest first, and whether more is waiting. */
export function historyResponseControl({ groupId, messages, more }) {
  return encodeControl({ kind: 'history-res', groupId, messages, more: Boolean(more) });
}

/** The admin removed the group; every member gets one of these. */
export function deletedControl({ groupId, name }) {
  return encodeControl({ kind: 'group-deleted', groupId, name: name || 'the group' });
}

/** A fresh 256-bit key, base64. */
export function createGroupKey() {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  return toBase64(raw);
}

function newEpochId() {
  const raw = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(raw, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** A keyring with one epoch. */
export function createKeyring() {
  const id = newEpochId();
  return { current: id, epochs: { [id]: createGroupKey() } };
}

/** A new epoch on top of the old ones: old messages stay readable. */
export function rotateKeyring(keyring) {
  const id = newEpochId();
  const epochs = { ...((keyring && keyring.epochs) || {}) };
  epochs[id] = createGroupKey();
  return { current: id, epochs };
}

/** Accepts a keyring, an older single-key envelope, or nothing. */
export function normalizeKeyring(source) {
  if (!source) return null;
  if (source.keyring && source.keyring.current && source.keyring.epochs) {
    return { current: source.keyring.current, epochs: { ...source.keyring.epochs } };
  }
  if (typeof source.key === 'string' && source.key) {
    return { current: 'k0', epochs: { k0: source.key } };
  }
  if (source.current && source.epochs) {
    return { current: source.current, epochs: { ...source.epochs } };
  }
  return null;
}

/** Two keyrings merged: the newer epoch wins, every older epoch is kept. */
export function mergeKeyrings(existing, incoming) {
  if (!existing) return incoming || null;
  if (!incoming) return existing;
  return {
    current: incoming.current || existing.current,
    epochs: { ...existing.epochs, ...incoming.epochs },
  };
}

async function importKey(keyBase64, usage) {
  return crypto.subtle.importKey('raw', fromBase64(keyBase64), 'AES-GCM', false, [usage]);
}

/** Encrypts one text message for a group with its current epoch key. */
export async function sealGroupText(keyring, text) {
  const epoch = keyring.current;
  const key = keyring.epochs[epoch];
  if (!key) throw new Error('This group has no key on this device');
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const imported = await importKey(key, 'encrypt');
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, imported, bytes),
  );
  // The epoch rides in front of the ciphertext so an old message still opens
  // after a rotation. The server only ever sees one opaque string.
  return { iv: toBase64(iv), ciphertext: `${epoch}:${toBase64(sealed)}` };
}

/** Decrypts one stored group message. Throws when this device has no key for it. */
export async function openGroupText(keyring, ivBase64, ciphertextBase64) {
  const raw = String(ciphertextBase64 ?? '');
  const cut = raw.indexOf(':');
  const epoch = cut > 0 ? raw.slice(0, cut) : keyring.current;
  const body = cut > 0 ? raw.slice(cut + 1) : raw;
  const key = keyring.epochs && keyring.epochs[epoch];
  if (!key) throw new Error('no key for this message');
  const imported = await importKey(key, 'decrypt');
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(ivBase64) },
    imported,
    fromBase64(body),
  );
  return new TextDecoder().decode(plain);
}
