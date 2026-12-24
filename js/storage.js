/**
 * Local storage for P-Chat.
 *
 * Everything here stays on this device: the device keys, the session token,
 * the message history and the outbox. Nothing is sent anywhere except the
 * public halves of keys and the ciphertext of a message.
 *
 * Storage is localStorage. That is readable by any script running on this
 * origin, which is the honest limitation of a browser app without a native
 * keystore: treat the device as the trust boundary, exactly as the README says.
 */

const PREFIX = 'pchat.';
const MAX_MESSAGES_PER_CHAT = 300;

function read(key, fallback) {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw === null) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function write(key, value) {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
    return true;
  } catch (err) {
    return false;
  }
}

function remove(key) {
  try {
    localStorage.removeItem(PREFIX + key);
  } catch {
    /* ignore */
  }
}

// --- device identity --------------------------------------------------------

export function getDevice(accountId) {
  return read(`device.${accountId}`, null);
}

export function saveDevice(accountId, device) {
  write(`device.${accountId}`, device);
}

export function getDeviceAccountIds() {
  const ids = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(`${PREFIX}device.`)) ids.push(key.slice(`${PREFIX}device.`.length));
  }
  return ids;
}

// --- session ----------------------------------------------------------------

export function getSession() {
  return read('session', null);
}

export function saveSession(session) {
  write('session', session);
}

export function clearSession() {
  remove('session');
}

// --- messages ---------------------------------------------------------------

function chatKey(accountId, peerId) {
  return `chat.${accountId}.${peerId}`;
}

export function getMessages(accountId, peerId) {
  return read(chatKey(accountId, peerId), []);
}

export function saveMessages(accountId, peerId, messages) {
  const trimmed = messages.slice(-MAX_MESSAGES_PER_CHAT);
  write(chatKey(accountId, peerId), trimmed);
}

export function appendMessage(accountId, peerId, message) {
  const messages = getMessages(accountId, peerId);
  messages.push(message);
  saveMessages(accountId, peerId, messages);
  return messages;
}

export function updateMessage(accountId, peerId, baseId, patch) {
  const messages = getMessages(accountId, peerId);
  let changed = null;
  const next = messages.map((message) => {
    if (message.baseId !== baseId) return message;
    changed = { ...message, ...patch };
    return changed;
  });
  if (changed) saveMessages(accountId, peerId, next);
  return changed;
}

/** A group's history lives on this device only: the server keeps none. */
export function getGroupMessages(accountId, groupId) {
  return read(`group.${accountId}.${groupId}`, []);
}

export function saveGroupMessages(accountId, groupId, messages) {
  const trimmed = messages.slice(-MAX_MESSAGES_PER_CHAT);
  write(`group.${accountId}.${groupId}`, trimmed);
}

export function getChatPeers(accountId) {
  const peers = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    const prefix = `${PREFIX}chat.${accountId}.`;
    if (key && key.startsWith(prefix)) peers.push(key.slice(prefix.length));
  }
  return peers;
}

// --- seen message ids (replay protection) -----------------------------------

export function getSeenIds(accountId) {
  return read(`seen.${accountId}`, []);
}

export function addSeenId(accountId, id) {
  const seen = getSeenIds(accountId);
  if (seen.includes(id)) return false;
  seen.push(id);
  write(`seen.${accountId}`, seen.slice(-2000));
  return true;
}

// --- identity key pins (trust on first use) ---------------------------------

export function getPin(accountId, deviceId) {
  return read(`pin.${accountId}`, {})[deviceId] || null;
}

export function setPin(accountId, deviceId, identityKey) {
  const pins = read(`pin.${accountId}`, {});
  pins[deviceId] = identityKey;
  write(`pin.${accountId}`, pins);
}

// --- preferences ------------------------------------------------------------

export function getPrefs() {
  return { sounds: true, ...read('prefs', {}) };
}

export function savePrefs(prefs) {
  write('prefs', prefs);
}

// --- development accounts ---------------------------------------------------

export function getDevAccounts() {
  return read('devAccounts', []);
}

export function addDevAccount(entry) {
  const accounts = getDevAccounts().filter((item) => item.accountId !== entry.accountId);
  accounts.push(entry);
  write('devAccounts', accounts);
}

export function clearAll() {
  const keys = [];
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && key.startsWith(PREFIX)) keys.push(key);
  }
  keys.forEach((key) => localStorage.removeItem(key));
}
