import { Api, ApiError } from './api.js';
import { Messenger } from './connection.js';
import * as crypto from './crypto.js';
import { Sounds } from './sounds.js';
import * as store from './storage.js';

const cfg = window.PCHAT_CONFIG || {};
const api = new Api(cfg.serverUrl || '');
const sounds = new Sounds('sounds/');

const FIREBASE_VERSION = '11.0.2';

const state = {
  device: null, // { accountId, deviceId, identity, signedPreKey, oneTimePreKeys }
  session: null, // { accountId, deviceId, token, expiresAt, mode, displayName }
  peers: new Map(), // accountId -> directory entry
  currentPeer: null,
  messages: new Map(), // peerId -> message[]
  unread: new Map(),
  receiptable: new Map(), // peerId -> [messageId] received in this session
  profile: null,
  meta: null,
  view: 'signin',
  connection: 'offline',
};

let messenger = null;
let directoryTimer = null;
let announceTimer = null;
let lastAnnouncedState = null;

// ------------------------------------------------------------------ helpers ---

const $ = (id) => document.getElementById(id);

function announce(message) {
  const live = $('live');
  if (!live) return;
  live.textContent = '';
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => {
    live.textContent = message;
  }, 80);
}

function showAlert(message) {
  const alert = $('alert');
  alert.textContent = message;
  alert.hidden = false;
}

function clearAlert() {
  const alert = $('alert');
  alert.textContent = '';
  alert.hidden = true;
}

function formatTime(timestamp) {
  try {
    return new Date(timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  } catch {
    return '';
  }
}

function formatLastSeen(timestamp) {
  const diffMinutes = Math.round((Date.now() - timestamp) / 60000);
  if (diffMinutes < 1) return 'last seen just now';
  if (diffMinutes < 60) return `last seen ${diffMinutes} minute${diffMinutes === 1 ? '' : 's'} ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `last seen ${diffHours} hour${diffHours === 1 ? '' : 's'} ago`;
  const diffDays = Math.round(diffHours / 24);
  if (diffDays === 1) return 'last seen yesterday';
  if (diffDays < 7) return `last seen ${diffDays} days ago`;
  try {
    return `last seen ${new Date(timestamp).toLocaleDateString()}`;
  } catch {
    return 'offline';
  }
}

function presenceText(entry) {
  if (!entry) return '';
  if (entry.online === null) return ''; // the person hid online and last seen
  if (entry.online) return 'Online';
  if (entry.lastSeen) return formatLastSeen(entry.lastSeen);
  return 'Offline';
}

function peerName(peerId) {
  const entry = state.peers.get(peerId);
  if (entry && entry.displayName) return entry.displayName;
  return 'Unknown person';
}

function stateWord(message) {
  switch (message.state) {
    case 'sending':
      return 'sending';
    case 'sent':
      return 'sent';
    case 'waiting':
      return 'waiting for the other person to come online';
    case 'delivered':
      return 'delivered';
    case 'read':
      return 'read';
    case 'failed':
      return 'not sent';
    default:
      return '';
  }
}

function tickGlyph(message) {
  if (message.state === 'read') return '✓✓';
  if (message.state === 'delivered') return '✓✓';
  if (message.state === 'sent' || message.state === 'waiting') return '✓';
  if (message.state === 'failed') return '!';
  return '…';
}

// -------------------------------------------------------------------- views ---

function showView(name) {
  state.view = name;
  for (const view of ['signin', 'list', 'chat']) {
    const node = $(`view-${view}`);
    if (node) node.hidden = view !== name;
  }
  const headingId = name === 'signin' ? 'signin-title' : name === 'list' ? 'list-title' : 'chat-title';
  const heading = $(headingId);
  if (heading) heading.focus();
  if (name !== 'list') stopDirectoryRefresh();
  if (name === 'list') startDirectoryRefresh();
}

// ------------------------------------------------------------------- sign in ---

function setSigninBusy(busy, message) {
  const google = $('btn-google');
  const dev = $('form-dev').querySelector('button[type="submit"]');
  if (google) google.disabled = busy;
  if (dev) dev.disabled = busy;
  if (message) announce(message);
}

async function createDevice(accountId) {
  const keys = await crypto.generateDeviceKeys(100);
  const device = {
    accountId,
    deviceId: crypto.randomId(),
    identity: keys.identity,
    signedPreKey: keys.signedPreKey,
    oneTimePreKeys: keys.oneTimePreKeys,
    createdAt: Date.now(),
  };
  store.saveDevice(accountId, device);
  return device;
}

async function signedPreKeyPayload(device) {
  const signature = await crypto.signPreKey(device.identity.privateKey, device.signedPreKey.publicKey);
  return { key: device.signedPreKey.publicKey, signature };
}

function applySession(result, mode, displayName) {
  const session = {
    accountId: result.accountId,
    deviceId: result.deviceId,
    token: result.token,
    expiresAt: Date.now() + (result.expiresIn || 900) * 1000,
    mode,
    displayName: displayName || '',
  };
  state.session = session;
  api.setToken(session.token);
  store.saveSession(session);
}

/** Firebase sign-in. The web config in config.js is public, not a secret. */
async function signInWithGoogle() {
  clearAlert();
  if (!firebaseConfigured()) {
    showAlert('Firebase is not configured in config.js, so Google sign-in cannot start.');
    return;
  }
  setSigninBusy(true, 'Opening Google sign-in');
  try {
    const { app, auth } = await loadFirebase();
    const { GoogleAuthProvider, signInWithPopup } = await import(
      `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`
    );
    const provider = new GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    const credential = await signInWithPopup(auth, provider);
    const user = credential.user;
    const idToken = await user.getIdToken();
    await completeFirebaseLogin(user.uid, idToken, user.displayName || '');
    void app;
  } catch (err) {
    setSigninBusy(false);
    showAlert(`Google sign-in failed: ${err && err.message ? err.message : 'unknown error'}`);
    announce('Sign in failed');
  }
}

async function completeFirebaseLogin(uid, idToken, displayName) {
  const accountId = await crypto.accountIdForFirebaseUid(uid);
  let device = store.getDevice(accountId);
  const fresh = !device;
  if (!device) device = await createDevice(accountId);

  const identityKey = device.identity.publicKey;
  const deviceProof = await crypto.createDeviceProof(
    device.identity.privateKey,
    accountId,
    device.deviceId,
    identityKey,
  );
  const signedPreKey = await signedPreKeyPayload(device);

  const payload = {
    idToken,
    deviceId: device.deviceId,
    identityKey,
    signedPreKey,
    oneTimePreKeys: device.oneTimePreKeys.map((key) => key.publicKey),
    deviceProof,
    rotateKey: false,
  };

  let result;
  try {
    result = await api.firebaseLogin(payload);
  } catch (err) {
    if (err instanceof ApiError && err.code === 'AUTH_IDENTITY_KEY_CONFLICT') {
      // The server has a different key for this device id (for example this
      // browser's storage was cleared). Rotating is the documented path.
      result = await api.firebaseLogin({ ...payload, rotateKey: true });
    } else {
      throw err;
    }
  }

  state.device = device;
  applySession(result, 'firebase', displayName);
  await afterSignIn();
}

/** Development login: no Google, no Firebase, server must run AUTH_MODE=dual. */
async function signInWithDevAccount(name) {
  clearAlert();
  const displayName = String(name || '').trim();
  if (!displayName) {
    showAlert('Type a display name first.');
    $('dev-name').focus();
    return;
  }

  setSigninBusy(true, 'Creating a local test account');
  try {
    let device = null;
    const known = store.getDevAccounts();
    if (known.length > 0) {
      device = store.getDevice(known[known.length - 1].accountId);
    }
    if (!device) {
      device = await createDevice(crypto.randomId());
    }

    const signedPreKey = await signedPreKeyPayload(device);
    let result;
    try {
      result = await api.registerLegacy({
        accountId: device.accountId,
        deviceId: device.deviceId,
        identityKey: device.identity.publicKey,
        signedPreKey,
        oneTimePreKeys: device.oneTimePreKeys.map((key) => key.publicKey),
      });
    } catch (err) {
      if (err instanceof ApiError && err.code === 'AUTH_IDENTITY_KEY_CONFLICT') {
        // A device id already registered with another key: start a clean account.
        device = await createDevice(crypto.randomId());
        const retrySignedPreKey = await signedPreKeyPayload(device);
        result = await api.registerLegacy({
          accountId: device.accountId,
          deviceId: device.deviceId,
          identityKey: device.identity.publicKey,
          signedPreKey: retrySignedPreKey,
          oneTimePreKeys: device.oneTimePreKeys.map((key) => key.publicKey),
        });
      } else {
        throw err;
      }
    }

    state.device = device;
    store.addDevAccount({ accountId: device.accountId, displayName });
    applySession(result, 'dev', displayName);
    await afterSignIn();

    // The legacy register endpoint does not carry a name, so set it here.
    try {
      const updated = await api.updateProfile({ displayName });
      state.profile = updated.profile;
    } catch {
      /* the profile can also be set later from the profile panel */
    }
    renderList();
  } catch (err) {
    setSigninBusy(false);
    const message = err instanceof ApiError ? `${err.code}: ${err.message}` : err.message;
    showAlert(`Could not sign in: ${message}`);
    announce('Sign in failed');
  }
}

/** Google API keys are 39 characters: "AIza" plus 35. */
const API_KEY_PATTERN = /^AIza[0-9A-Za-z_-]{35}$/;

/**
 * Catches a mangled copy of the Firebase web config before the SDK does, so the
 * message says what is wrong instead of "api-key-not-valid".
 * Exposed on window so a test or a support call can read the verdict.
 */
function validateFirebaseConfig() {
  const firebase = (cfg && cfg.firebase) || {};
  const result = { ok: true, apiKeyLength: (firebase.apiKey || '').length, reason: '' };
  if (!firebase.apiKey || !firebase.projectId || !firebase.appId) {
    result.ok = false;
    result.reason = 'config.js is missing the Firebase web config';
  } else if (!API_KEY_PATTERN.test(firebase.apiKey)) {
    result.ok = false;
    result.reason = `the apiKey in config.js is not a well-formed Google API key (${result.apiKeyLength} characters, expected 39)`;
  }
  window.__pchatConfigCheck = result;
  return result;
}

function firebaseConfigured() {
  return validateFirebaseConfig().ok;
}

let firebaseHandle = null;

async function loadFirebase() {
  if (firebaseHandle) return firebaseHandle;
  const { initializeApp } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-app.js`);
  const { getAuth } = await import(`https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`);
  const app = initializeApp(cfg.firebase);
  const auth = getAuth(app);
  firebaseHandle = { app, auth };
  return firebaseHandle;
}

// --------------------------------------------------------------- after login ---

async function afterSignIn() {
  setSigninBusy(false);
  clearAlert();
  state.messages.clear();
  state.unread.clear();
  state.receiptable.clear();
  state.peers.clear();

  startMessenger();
  showView('list');
  $('conn-status').textContent = 'Connecting…';
  announce(`Signed in as ${state.session.displayName || 'you'}`);

  await Promise.allSettled([refreshDirectory(), loadProfile(), replenishPreKeys()]);
  openConversationsFromStorage();
}

function startMessenger() {
  if (messenger) messenger.disconnect();
  messenger = new Messenger({
    api,
    device: state.device,
    handlers: {
      onState: handleConnectionState,
      onMessage: handleIncomingMessage,
      onSent: (baseId, nextState, reason) => updateOutgoing(baseId, nextState, reason),
      onReceipt: (baseId, status) => updateOutgoing(baseId, status === 'read' ? 'read' : 'delivered'),
      onError: (frame) => {
        if (frame.code === 'RATE_LIMIT_EXCEEDED') {
          announce('Too many actions at once. Slowing down.');
          return;
        }
        announce(`Server said: ${frame.message || frame.code}`);
      },
      onDecryptError: (err) => {
        announce(`A message arrived that could not be read: ${err.message}`);
      },
      onSessionExpiring: () => {
        void refreshSession();
      },
      onFatal: (reason) => {
        showAlert(`The connection was refused: ${reason}`);
        announce(`Connection refused: ${reason}`);
      },
    },
  });
  messenger.setToken(state.session.token);
  messenger.connect();
}

function handleConnectionState(next) {
  state.connection = next;
  const label =
    next === 'online' ? 'Connected' : next === 'connecting' ? 'Connecting…' : next === 'reconnecting' ? 'Connection lost. Reconnecting…' : 'Offline';
  const node = $('conn-status');
  if (node) node.textContent = label;

  if (lastAnnouncedState !== next) {
    if (next === 'online') announce('Connected');
    else if (next === 'reconnecting') announce('Connection lost. Reconnecting.');
    lastAnnouncedState = next;
  }
}

async function refreshSession() {
  try {
    if (state.session.mode === 'firebase' && firebaseConfigured()) {
      const { auth } = await loadFirebase();
      const user = auth.currentUser;
      if (!user) throw new Error('No Google session any more');
      const idToken = await user.getIdToken(true);
      const accountId = await crypto.accountIdForFirebaseUid(user.uid);
      const device = state.device;
      const deviceProof = await crypto.createDeviceProof(
        device.identity.privateKey,
        accountId,
        device.deviceId,
        device.identity.publicKey,
      );
      const result = await api.firebaseLogin({
        idToken,
        deviceId: device.deviceId,
        identityKey: device.identity.publicKey,
        signedPreKey: await signedPreKeyPayload(device),
        oneTimePreKeys: device.oneTimePreKeys.map((key) => key.publicKey),
        deviceProof,
        rotateKey: false,
      });
      applySession(result, 'firebase', state.session.displayName);
    } else {
      const device = state.device;
      const timestamp = Date.now();
      const signature = await crypto.signEd25519(
        device.identity.privateKey,
        `${device.accountId}:${device.deviceId}:${timestamp}`,
      );
      const result = await api.tokenChallenge({
        accountId: device.accountId,
        deviceId: device.deviceId,
        timestamp,
        signature,
      });
      applySession(result, 'dev', state.session.displayName);
    }

    if (messenger) {
      messenger.setToken(state.session.token);
      messenger.disconnect();
      messenger.connect();
    }
    return true;
  } catch (err) {
    announce('Your session could not be renewed. Sign in again.');
    showAlert('Your session expired. Please sign in again.');
    await signOut(false);
    return false;
  }
}

async function replenishPreKeys() {
  try {
    const me = await api.me();
    const remaining = typeof me.oneTimePreKeys === 'number' ? me.oneTimePreKeys : 0;
    const low = typeof me.lowWatermark === 'number' ? me.lowWatermark : 20;
    if (remaining >= low) return;

    const fresh = [];
    for (let i = 0; i < 50; i += 1) {
      fresh.push(await crypto.generateX25519KeyPair());
    }
    await api.uploadPreKeys(fresh.map((key) => key.publicKey));
    state.device.oneTimePreKeys = state.device.oneTimePreKeys.concat(fresh).slice(-200);
    store.saveDevice(state.device.accountId, state.device);
  } catch {
    // Not fatal: sending still works with the signed prekey alone.
  }
}

async function signOut(announceIt = true) {
  if (messenger) {
    messenger.disconnect();
    messenger = null;
  }
  stopDirectoryRefresh();
  store.clearSession();
  state.session = null;
  state.device = null;
  state.currentPeer = null;
  state.peers.clear();
  state.messages.clear();
  state.unread.clear();
  api.setToken(null);
  showView('signin');
  if (announceIt) announce('Signed out');
}

// ---------------------------------------------------------------- directory ---

async function refreshDirectory() {
  if (!state.session) return;
  try {
    const all = [];
    let after = null;
    for (let page = 0; page < 5; page += 1) {
      const result = await api.directory(100, after);
      all.push(...(result.accounts || []));
      after = result.nextAfter;
      if (!after) break;
    }
    state.peers = new Map(all.map((entry) => [entry.accountId, entry]));
    renderList();
    if (state.currentPeer) updateChatHeader();
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) {
      void refreshSession();
      return;
    }
    announce('The list of people could not be loaded.');
  }
}

function startDirectoryRefresh() {
  if (directoryTimer) return;
  directoryTimer = setInterval(() => {
    if (document.visibilityState === 'visible' && state.session) void refreshDirectory();
  }, 20000);
}

function stopDirectoryRefresh() {
  if (directoryTimer) clearInterval(directoryTimer);
  directoryTimer = null;
}

function renderList() {
  const list = $('chat-list');
  if (!list) return;
  const filter = ($('search').value || '').trim().toLowerCase();

  const peers = [...state.peers.values()]
    .filter((entry) => !entry.isSelf)
    .filter((entry) => !filter || entry.displayName.toLowerCase().includes(filter))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  list.textContent = '';
  const empty = $('list-empty');
  if (empty) {
    empty.hidden = peers.length > 0;
    empty.textContent = filter
      ? 'Nobody matches that name.'
      : 'Nobody else has signed in yet. When someone signs in to P-Chat they appear here.';
  }

  for (const entry of peers) {
    const unread = state.unread.get(entry.accountId) || 0;
    const presence = presenceText(entry);
    const details = [];
    if (entry.gender) details.push(entry.gender);
    if (entry.dateOfBirth) details.push(`born ${entry.dateOfBirth}`);

    const label = [entry.displayName, presence, details.join(', '), unread > 0 ? `${unread} unread message${unread === 1 ? '' : 's'}` : '']
      .filter(Boolean)
      .join('. ');

    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'peer';
    button.setAttribute('aria-label', label);

    const name = document.createElement('span');
    name.className = 'peer-name';
    name.textContent = entry.displayName;

    const meta = document.createElement('span');
    meta.className = 'peer-meta';
    meta.setAttribute('aria-hidden', 'true');
    meta.textContent = [presence, details.join(', ')].filter(Boolean).join(' · ');

    button.append(name, meta);

    if (unread > 0) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.textContent = String(unread);
      button.append(badge);
    }

    button.addEventListener('click', () => openChat(entry.accountId));
    item.append(button);
    list.append(item);
  }
}

function updateChatHeader() {
  const peerId = state.currentPeer;
  if (!peerId) return;
  const entry = state.peers.get(peerId);
  const title = $('chat-title');
  if (title) title.textContent = entry ? entry.displayName : 'Chat';
  const presence = $('chat-presence');
  if (presence) presence.textContent = presenceText(entry);
}

// ---------------------------------------------------------------------- chat ---

function openConversationsFromStorage() {
  // Warm the message cache from disk so opening a chat is instant.
  for (const peerId of store.getChatPeers(state.session.accountId)) {
    state.messages.set(peerId, store.getMessages(state.session.accountId, peerId));
  }
}

async function openChat(peerId) {
  state.currentPeer = peerId;
  if (!state.messages.has(peerId)) {
    state.messages.set(peerId, store.getMessages(state.session.accountId, peerId));
  }
  state.unread.set(peerId, 0);
  renderList();
  updateChatHeader();
  showView('chat');
  renderChat();
  markConversationRead(peerId);

  const log = $('log');
  if (log) {
    log.focus();
    const count = (state.messages.get(peerId) || []).length;
    announce(`Chat with ${peerName(peerId)} opened. ${count} message${count === 1 ? '' : 's'}.`);
  }
  $('composer').value = '';
}

function closeChat() {
  state.currentPeer = null;
  showView('list');
  renderList();
  announce('Back to the chat list');
}

function renderChat() {
  const log = $('log');
  const peerId = state.currentPeer;
  if (!log || !peerId) return;
  log.textContent = '';
  const messages = state.messages.get(peerId) || [];
  const name = peerName(peerId);
  log.setAttribute('aria-label', `Messages with ${name}`);

  for (const message of messages) {
    const item = document.createElement('li');
    item.className = `msg ${message.direction === 'out' ? 'out' : 'in'}`;
    item.dataset.state = message.state || '';

    const who = message.direction === 'out' ? 'You' : name;
    const spoken = message.direction === 'out'
      ? `${who}, ${formatTime(message.sentAt)}, ${stateWord(message)}: ${message.text}`
      : `${who}, ${formatTime(message.sentAt)}: ${message.text}`;
    item.setAttribute('aria-label', spoken);

    const bubble = document.createElement('p');
    bubble.className = 'bubble';
    bubble.textContent = message.text;

    const meta = document.createElement('p');
    meta.className = 'msg-meta';
    meta.setAttribute('aria-hidden', 'true');
    const time = document.createElement('span');
    time.textContent = formatTime(message.sentAt);
    meta.append(time);
    if (message.direction === 'out') {
      const ticks = document.createElement('span');
      ticks.className = `ticks ticks-${message.state || 'sending'}`;
      ticks.textContent = tickGlyph(message);
      meta.append(' ', ticks);
    }

    item.append(bubble, meta);
    log.append(item);
  }

  // Keep the newest message in view without stealing focus.
  log.scrollTop = log.scrollHeight;
}

function addMessageToChat(peerId, message) {
  const messages = state.messages.get(peerId) || store.getMessages(state.session.accountId, peerId);
  const existing = messages.findIndex((item) => item.baseId === message.baseId);
  if (existing >= 0) {
    messages[existing] = { ...messages[existing], ...message };
  } else {
    messages.push(message);
  }
  state.messages.set(peerId, messages);
  store.saveMessages(state.session.accountId, peerId, messages);
}

async function sendCurrentMessage() {
  const composer = $('composer');
  const text = composer.value.trim();
  if (!text) {
    announce('Type a message first');
    composer.focus();
    return;
  }
  const peerId = state.currentPeer;
  if (!peerId) return;
  if (!messenger || messenger.state !== 'online') {
    showAlert('Not connected right now. The message was not sent.');
    announce('Not connected. The message was not sent.');
    return;
  }

  composer.value = '';
  sounds.play('message_send');

  try {
    const message = await messenger.sendText(peerId, text);
    addMessageToChat(peerId, message);
    renderChat();
    announce('Sending');
  } catch (err) {
    // Give the text back rather than losing it.
    composer.value = text;
    const detail = err instanceof ApiError ? err.message : err.message;
    showAlert(`Message not sent: ${detail}`);
    announce(`Message not sent: ${detail}`);
  }
}

function updateOutgoing(baseId, nextState, reason) {
  let peerId = null;
  for (const [candidate, messages] of state.messages) {
    if (messages.some((message) => message.baseId === baseId)) {
      peerId = candidate;
      break;
    }
  }
  if (!peerId && state.session) {
    for (const candidate of store.getChatPeers(state.session.accountId)) {
      const messages = store.getMessages(state.session.accountId, candidate);
      if (messages.some((message) => message.baseId === baseId)) {
        peerId = candidate;
        state.messages.set(candidate, messages);
        break;
      }
    }
  }
  if (!peerId) return;

  const messages = state.messages.get(peerId) || [];
  const message = messages.find((item) => item.baseId === baseId);
  if (!message) return;

  const rank = { sending: 0, waiting: 1, sent: 2, delivered: 3, read: 4, failed: 5 };
  const currentRank = rank[message.state] ?? 0;
  const nextRank = rank[nextState] ?? 0;
  if (nextState !== 'failed' && nextRank <= currentRank) return;

  message.state = nextState;
  store.saveMessages(state.session.accountId, peerId, messages);

  const isNewest = messages.filter((item) => item.direction === 'out').slice(-1)[0]?.baseId === baseId;
  if (state.currentPeer === peerId) renderChat();

  if (nextState === 'failed') {
    showAlert(`A message could not be sent${reason ? `: ${reason}` : ''}`);
    announce('A message could not be sent');
  } else if (isNewest && (nextState === 'delivered' || nextState === 'read')) {
    announce(nextState === 'read' ? `Read by ${peerName(peerId)}` : `Delivered to ${peerName(peerId)}`);
  }
}

function markConversationRead(peerId) {
  if (!messenger || messenger.state !== 'online') return;
  const pending = state.receiptable.get(peerId) || [];
  if (pending.length === 0) return;
  messenger.markRead(peerId, pending);
  state.receiptable.set(peerId, []);
}

function handleIncomingMessage(message) {
  const peerId = message.peerId;
  addMessageToChat(peerId, {
    baseId: message.baseId,
    peerId,
    direction: 'in',
    text: message.text,
    sentAt: message.sentAt,
    state: 'received',
    envelopeIds: [message.messageId],
  });

  const receiptList = state.receiptable.get(peerId) || [];
  receiptList.push(message.messageId);
  state.receiptable.set(peerId, receiptList);

  sounds.play('message_received');

  const entry = state.peers.get(peerId);
  if (!entry) {
    // Someone who signed in after our last directory refresh.
    void refreshDirectory();
  }

  const chatOpen = state.currentPeer === peerId && state.view === 'chat';
  if (chatOpen) {
    renderChat();
    markConversationRead(peerId);
    announce(`${peerName(peerId)} says: ${message.text}`);
  } else {
    const count = (state.unread.get(peerId) || 0) + 1;
    state.unread.set(peerId, count);
    renderList();
    announce(`New message from ${peerName(peerId)}: ${message.text}`);
  }
}

// ------------------------------------------------------------------- profile ---

async function loadProfile() {
  try {
    const result = await api.profile();
    state.profile = result.profile;
    fillProfileForm();
  } catch {
    /* the panel stays empty; saving still works */
  }
}

function fillProfileForm() {
  const profile = state.profile;
  if (!profile) return;
  $('profile-name').value = profile.displayName || '';
  $('profile-show-last-seen').checked = Boolean(profile.showLastSeen);
  $('profile-gender').value = profile.gender || '';
  $('profile-show-gender').checked = Boolean(profile.showGender);
  $('profile-dob').value = profile.dateOfBirth || '';
  $('profile-show-dob').checked = Boolean(profile.showDateOfBirth);
  $('pref-sounds').checked = store.getPrefs().sounds !== false;
}

async function saveProfile() {
  const status = $('profile-status');
  const patch = {
    displayName: $('profile-name').value.trim(),
    showLastSeen: $('profile-show-last-seen').checked,
    gender: $('profile-gender').value || null,
    showGender: $('profile-show-gender').checked,
    dateOfBirth: $('profile-dob').value.trim() || null,
    showDateOfBirth: $('profile-show-dob').checked,
  };
  if (!patch.displayName) {
    status.textContent = 'A display name is required.';
    announce('A display name is required');
    $('profile-name').focus();
    return;
  }

  const prefs = store.getPrefs();
  prefs.sounds = $('pref-sounds').checked;
  store.savePrefs(prefs);
  sounds.setEnabled(prefs.sounds);

  try {
    const result = await api.updateProfile(patch);
    state.profile = result.profile;
    fillProfileForm();
    status.textContent = 'Profile saved.';
    announce('Profile saved');
    void refreshDirectory();
  } catch (err) {
    const detail = err instanceof ApiError ? err.message : err.message;
    status.textContent = `Could not save: ${detail}`;
    announce(`Profile could not be saved: ${detail}`);
  }
}

// --------------------------------------------------------------------- boot ---

function wireEvents() {
  $('btn-google').addEventListener('click', () => void signInWithGoogle());
  $('form-dev').addEventListener('submit', (event) => {
    event.preventDefault();
    void signInWithDevAccount($('dev-name').value);
  });

  $('btn-refresh').addEventListener('click', () => {
    announce('Refreshing the list of people');
    void refreshDirectory();
  });
  $('btn-signout').addEventListener('click', () => void signOut());

  $('search').addEventListener('input', () => renderList());

  $('form-profile').addEventListener('submit', (event) => {
    event.preventDefault();
    void saveProfile();
  });

  $('btn-back').addEventListener('click', () => closeChat());

  $('form-send').addEventListener('submit', (event) => {
    event.preventDefault();
    void sendCurrentMessage();
  });

  $('composer').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendCurrentMessage();
    }
  });

  // Escape leaves the conversation from anywhere inside it, not only from the
  // text box: a keyboard user should never have to find a particular field.
  $('view-chat').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeChat();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && state.session) {
      void refreshDirectory();
      if (state.currentPeer) markConversationRead(state.currentPeer);
    }
  });
}

async function boot() {
  if (!crypto.cryptoAvailable()) {
    showAlert(
      'This browser cannot run P-Chat here: the page must be served over HTTPS or from localhost, because the encryption keys need the Web Crypto API.',
    );
    announce('P-Chat cannot start: the page is not in a secure context.');
    return;
  }

  sounds.setEnabled(store.getPrefs().sounds !== false);
  sounds.preload();
  wireEvents();

  const devPanel = $('dev-login');
  if (devPanel) devPanel.hidden = cfg.enableDevLogin === false;

  const configCheck = validateFirebaseConfig();
  if (configCheck.ok) {
    $('firebase-block').hidden = false;
    $('firebase-missing').hidden = true;
  } else {
    $('firebase-block').hidden = true;
    const note = $('firebase-missing');
    note.hidden = false;
    if (configCheck.reason) {
      note.textContent = `Google sign-in is switched off: ${configCheck.reason}. Fix config.js, or use the local development login below.`;
    }
  }

  try {
    state.meta = await api.meta();
  } catch {
    /* the app still works; the sign-in attempt reports a real error */
  }

  const session = store.getSession();
  if (session && session.accountId) {
    const device = store.getDevice(session.accountId);
    if (device) {
      state.device = device;
      state.session = session;
      api.setToken(session.token);
      if (session.expiresAt && session.expiresAt > Date.now() + 60000) {
        await afterSignIn();
        return;
      }
      const renewed = await refreshSession();
      if (renewed) return;
      return;
    }
  }

  showView('signin');
}

void boot();
