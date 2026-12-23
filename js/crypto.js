/**
 * P-Chat web crypto.
 *
 * What it does, in one paragraph, because it is the part that matters:
 *
 *  - Each device generates an Ed25519 identity key (signing) and an X25519
 *    signed prekey, plus 100 one-time X25519 prekeys. The private halves never
 *    leave the browser; only the public halves are uploaded, and the server
 *    checks an Ed25519 device proof before it accepts them.
 *  - Sending to a device starts with the server's prekey bundle for that
 *    device. The sender makes a fresh ephemeral X25519 key for every message
 *    and computes three Diffie-Hellman results:
 *        DH1 = DH(ephemeral,  recipient signed prekey)
 *        DH2 = DH(ephemeral,  recipient one-time prekey)   [when one is left]
 *        DH3 = DH(sender signed prekey, recipient signed prekey)
 *    Their concatenation is run through HKDF-SHA256 to get a 32-byte AES key.
 *  - The message is sealed with AES-256-GCM, and the whole header plus the
 *    ciphertext is signed with the sender's Ed25519 identity key, so the
 *    receiver can tell a forged message from a real one.
 *
 * What this is NOT (see README): there is no double ratchet. One ephemeral key
 * per message gives forward secrecy for the sender's side, but a stolen
 * recipient signed-prekey would decrypt old messages. The wire format carries
 * a version and an algorithm name so a ratchet can replace it later without
 * breaking old clients.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const ALG = 'x25519-hkdf-aesgcm-v1';
export const PROTOCOL_VERSION = 1;

const HKDF_SALT = textEncoder.encode('p-chat-x3dh-v1');
const HKDF_INFO = 'p-chat-msg-v1';

/** Fields covered by the Ed25519 signature, in this exact order. */
const SIGNED_FIELDS = ['v', 'alg', 'id', 'from', 'fromDevice', 'to', 'toDevice', 'ik', 'epk', 'spk', 'opk', 'iv', 'ct'];

// --------------------------------------------------------------- encoding ---

export function toBase64(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i += 1) binary += String.fromCharCode(view[i]);
  return btoa(binary);
}

export function fromBase64(value) {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function concat(parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function randomId() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ------------------------------------------------------------------- keys ---

export async function generateIdentityKeyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  return {
    publicKey: toBase64(await crypto.subtle.exportKey('spki', pair.publicKey)),
    privateKey: toBase64(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
  };
}

export async function generateX25519KeyPair() {
  const pair = await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits']);
  return {
    publicKey: toBase64(await crypto.subtle.exportKey('spki', pair.publicKey)),
    privateKey: toBase64(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
  };
}

/** Everything a device needs to register and to receive messages. */
export async function generateDeviceKeys(oneTimePreKeyCount = 100) {
  const identity = await generateIdentityKeyPair();
  const signedPreKey = await generateX25519KeyPair();
  const oneTimePreKeys = [];
  for (let i = 0; i < oneTimePreKeyCount; i += 1) {
    oneTimePreKeys.push(await generateX25519KeyPair());
  }
  return { identity, signedPreKey, oneTimePreKeys };
}

async function importEd25519Private(base64) {
  return crypto.subtle.importKey('pkcs8', fromBase64(base64), { name: 'Ed25519' }, false, ['sign']);
}

async function importEd25519Public(base64) {
  return crypto.subtle.importKey('spki', fromBase64(base64), { name: 'Ed25519' }, false, ['verify']);
}

async function importX25519Private(base64) {
  return crypto.subtle.importKey('pkcs8', fromBase64(base64), { name: 'X25519' }, false, ['deriveBits']);
}

async function importX25519Public(base64) {
  return crypto.subtle.importKey('spki', fromBase64(base64), { name: 'X25519' }, false, []);
}

export async function signEd25519(privateKeyBase64, message) {
  const key = await importEd25519Private(privateKeyBase64);
  const signature = await crypto.subtle.sign({ name: 'Ed25519' }, key, textEncoder.encode(message));
  return toBase64(signature);
}

export async function verifyEd25519(publicKeyBase64, message, signatureBase64) {
  try {
    const key = await importEd25519Public(publicKeyBase64);
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      fromBase64(signatureBase64),
      textEncoder.encode(message),
    );
  } catch {
    return false;
  }
}

async function diffieHellman(privateKeyBase64, publicKeyBase64) {
  const privateKey = await importX25519Private(privateKeyBase64);
  const publicKey = await importX25519Public(publicKeyBase64);
  const bits = await crypto.subtle.deriveBits({ name: 'X25519', public: publicKey }, privateKey, 256);
  return new Uint8Array(bits);
}

// ------------------------------------------------------------- primitives ---

async function hkdf(ikm, length = 32) {
  const baseKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: textEncoder.encode(HKDF_INFO) },
    baseKey,
    length * 8,
  );
  return new Uint8Array(bits);
}

async function aesGcmEncrypt(keyBytes, iv, plaintextBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['encrypt']);
  const out = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintextBytes);
  return new Uint8Array(out);
}

async function aesGcmDecrypt(keyBytes, iv, ciphertextBytes) {
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const out = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ciphertextBytes);
  return new Uint8Array(out);
}

// ------------------------------------------------------------- account id ---

/**
 * The same pure function the server uses: a Firebase uid maps to one accountId.
 * Kept in the client so the device proof can be signed before the first login.
 */
export async function accountIdForFirebaseUid(uid) {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', textEncoder.encode(`pixelchat:firebase-account:v1:${uid}`)),
  );
  const bytes = digest.slice(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// ------------------------------------------------------------ device proof ---

export function deviceBindingMessage(accountId, deviceId, identityKey) {
  return `pixelchat:device-bind:v1:${accountId}:${deviceId}:${identityKey}`;
}

export async function createDeviceProof(identityPrivateKey, accountId, deviceId, identityKey) {
  return signEd25519(identityPrivateKey, deviceBindingMessage(accountId, deviceId, identityKey));
}

/** The signed prekey carries an Ed25519 signature by the device identity key. */
export async function signPreKey(identityPrivateKey, signedPreKeyPublic) {
  return signEd25519(identityPrivateKey, signedPreKeyPublic);
}

export async function verifyPreKeySignature(identityKey, signedPreKeyPublic, signature) {
  return verifyEd25519(identityKey, signedPreKeyPublic, signature);
}

// --------------------------------------------------------------- messages ---

function canonicalHeader(header) {
  return SIGNED_FIELDS.map((field) => (header[field] === undefined || header[field] === null ? '' : String(header[field]))).join('|');
}

/**
 * Seals one message for one recipient device.
 *
 * @returns {{ payload: string, iv: string, baseId: string }}
 */
export async function sealMessage({ device, bundle, recipientAccountId, recipientDeviceId, baseId, text, sentAt, media }) {
  if (!bundle || !bundle.signedPreKey || !bundle.signedPreKey.key) {
    throw new Error('Recipient key bundle is incomplete');
  }

  const ephemeral = await generateX25519KeyPair();
  const parts = [await diffieHellman(ephemeral.privateKey, bundle.signedPreKey.key)];
  if (bundle.oneTimePreKey) {
    parts.push(await diffieHellman(ephemeral.privateKey, bundle.oneTimePreKey));
  }
  parts.push(await diffieHellman(device.signedPreKey.privateKey, bundle.signedPreKey.key));
  const key = await hkdf(concat(parts));

  const iv = crypto.getRandomValues(new Uint8Array(12));
  const header = {
    v: PROTOCOL_VERSION,
    alg: ALG,
    id: baseId,
    from: device.accountId,
    fromDevice: device.deviceId,
    to: recipientAccountId,
    toDevice: recipientDeviceId,
    ik: device.identity.publicKey,
    epk: ephemeral.publicKey,
    spk: device.signedPreKey.publicKey,
    opk: bundle.oneTimePreKey || '',
    iv: toBase64(iv),
  };

  // A voice or video message carries a descriptor next to the text: the
  // media id, the content key and the IV. All of it sits inside the encrypted
  // payload, so the server sees none of it, and the GCM tag covers it, so it
  // cannot be swapped without the recipient noticing.
  const plaintext = textEncoder.encode(
    JSON.stringify({ text, sentAt, from: device.accountId, fromDevice: device.deviceId, media: media ?? null }),
  );
  header.ct = toBase64(await aesGcmEncrypt(key, iv, plaintext));
  header.sig = await signEd25519(device.identity.privateKey, canonicalHeader(header));

  return {
    payload: toBase64(textEncoder.encode(JSON.stringify(header))),
    iv: header.iv,
    baseId,
  };
}

/** Reasons a message cannot be read. Kept as codes so the UI can stay calm. */
export const DECRYPT_ERROR = {
  NOT_FOR_ME: 'not-for-me',
  UNKNOWN_PREKEY: 'unknown-prekey',
  BAD_SIGNATURE: 'bad-signature',
  UNSUPPORTED: 'unsupported',
  CORRUPT: 'corrupt',
};

/**
 * Opens one incoming payload.
 *
 * @returns {{ header: object, text: string, sentAt: number }}
 */
export async function openMessage({ payload, device, pinLookup }) {
  let header;
  try {
    header = JSON.parse(textDecoder.decode(fromBase64(payload)));
  } catch {
    throw new DecryptError(DECRYPT_ERROR.CORRUPT, 'Message is not valid JSON');
  }

  if (!header || typeof header !== 'object' || header.v !== PROTOCOL_VERSION || header.alg !== ALG) {
    throw new DecryptError(DECRYPT_ERROR.UNSUPPORTED, 'Unsupported message format');
  }
  if (header.toDevice && header.toDevice !== device.deviceId) {
    throw new DecryptError(DECRYPT_ERROR.NOT_FOR_ME, 'Message was sealed for another device');
  }

  let oneTimePreKeyPrivate = null;
  if (header.opk) {
    const match = (device.oneTimePreKeys || []).find((item) => item.publicKey === header.opk);
    if (!match) {
      throw new DecryptError(DECRYPT_ERROR.UNKNOWN_PREKEY, 'One-time prekey not on this device');
    }
    oneTimePreKeyPrivate = match.privateKey;
  }

  const parts = [await diffieHellman(device.signedPreKey.privateKey, header.epk)];
  if (header.opk) parts.push(await diffieHellman(oneTimePreKeyPrivate, header.epk));
  parts.push(await diffieHellman(device.signedPreKey.privateKey, header.spk));
  const key = await hkdf(concat(parts));

  const signatureOk = await verifyEd25519(header.ik, canonicalHeader(header), header.sig);
  if (!signatureOk) {
    throw new DecryptError(DECRYPT_ERROR.BAD_SIGNATURE, 'Signature check failed');
  }

  // Trust on first use: remember the identity key of each device. A later
  // message that claims a different key for the same device is reported, not
  // silently accepted.
  if (pinLookup) {
    const known = pinLookup(header.fromDevice);
    if (!known) {
      pinLookup(header.fromDevice, header.ik);
    } else if (known !== header.ik) {
      throw new DecryptError(DECRYPT_ERROR.BAD_SIGNATURE, 'Identity key changed for this device');
    }
  }

  let plaintext;
  try {
    plaintext = await aesGcmDecrypt(key, fromBase64(header.iv), fromBase64(header.ct));
  } catch {
    throw new DecryptError(DECRYPT_ERROR.CORRUPT, 'Could not decrypt the message');
  }

  let body;
  try {
    body = JSON.parse(textDecoder.decode(plaintext));
  } catch {
    throw new DecryptError(DECRYPT_ERROR.CORRUPT, 'Decrypted payload is not JSON');
  }

  return {
    header,
    text: String(body.text ?? ''),
    media: body.media && typeof body.media === 'object' ? body.media : null,
    sentAt: Number(body.sentAt) || Date.now(),
  };
}

export class DecryptError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DecryptError';
    this.code = code;
  }
}

/** True when this browser can run the client at all. */
export function cryptoAvailable() {
  return Boolean(globalThis.crypto && globalThis.crypto.subtle && globalThis.isSecureContext);
}
