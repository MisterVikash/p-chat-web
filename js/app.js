import { Api, ApiError } from './api.js';
import { Messenger } from './connection.js';
import * as crypto from './crypto.js';
import { CallSession } from './calls.js';
import * as media from './media.js';
import { Camera, cameraSupported } from './camera.js';
import * as groups from './groups.js';
import { Sounds } from './sounds.js';
import * as store from './storage.js';

const cfg = window.PCHAT_CONFIG || {};
const api = new Api(cfg.serverUrl || '');
const sounds = new Sounds('sounds/');

// A browser only lets sound start after the person has touched the page, and
// an incoming call arrives with no touch at all. Unlock once, on the very first
// click or key press anywhere, so the ring is heard when it matters.
for (const type of ['pointerdown', 'keydown', 'touchstart']) {
  document.addEventListener(type, () => sounds.unlock(), { once: true, capture: true });
}

const FIREBASE_VERSION = '11.0.2';
const REDIRECT_PENDING_KEY = 'pchat.redirect.pending';
// The Google account that signed in last, so the next visit can offer
// "Continue as <name>" instead of a list of accounts.
const LAST_GOOGLE_KEY = 'pchat.lastGoogleAccount';
const GIS_SRC = 'https://accounts.google.com/gsi/client';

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
  mediaCache: new Map(), // mediaId -> { url, mime, kind, sizeBytes, durationMs }
};

let messenger = null;
let calls = null; // CallSession: voice and video calls (js/calls.js)
let recorder = null; // VoiceRecorder while a recording is open
let pendingVoice = null; // { blob, mimeType, durationMs, url } waiting to be sent
// Where a finished recording goes: the open chat, or the open group.
state.recordTarget = 'peer';
// Where a poll goes, and where a photo taken in the camera goes.
state.pollTarget = 'peer';
state.mediaTarget = 'peer';
let pendingVideo = null; // { file, durationMs, url } waiting to be sent
let pendingFile = null; // { file } any other attachment waiting to be sent
let pendingPhoto = null; // { blob, url } a photo taken in the camera panel
const camera = new Camera(); // the one live camera stream, shared by preview and video
let videoRecording = null; // { stop() } while a held-down video is recording
let playingMediaId = null;
let recordTimer = null; // interval that updates the recording clock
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
    case 'queued':
      return 'delivered to the server, will arrive when they open the app';
    case 'expired':
      return 'not delivered, it expired before they opened the app';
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
  if (message.state === 'sent' || message.state === 'waiting' || message.state === 'queued') return '✓';
  if (message.state === 'failed') return '!';
  return '…';
}

// -------------------------------------------------------------------- views ---

const VIEWS = ['signin', 'home', 'list', 'groups', 'group', 'people', 'profile', 'chat', 'join'];
const VIEW_HEADINGS = {
  signin: 'signin-title',
  home: 'home-title',
  list: 'list-title',
  groups: 'groups-title',
  group: 'group-title',
  people: 'people-title',
  profile: 'profile-title',
  chat: 'chat-title',
  join: 'join-title',
};

function showView(name) {
  state.view = name;
  for (const view of VIEWS) {
    const node = $(`view-${view}`);
    if (node) node.hidden = view !== name;
  }
  const tabs = $('tabs');
  if (tabs) tabs.hidden = name === 'signin' || name === 'chat' || name === 'join';
  syncTabs(name);
  const heading = $(VIEW_HEADINGS[name] || 'list-title');
  if (heading) heading.focus();
  if (name !== 'list') stopDirectoryRefresh();
  if (name === 'list') startDirectoryRefresh();
  if (name === 'groups') void loadPublicGroups();
  if (name === 'signin') showContinueButton();
}

// ------------------------------------------------------------------- sign in ---

function wireDevLogin() {
  const devForm = $('form-dev');
  if (!devForm || devForm.dataset.wired === '1') return;
  devForm.dataset.wired = '1';
  devForm.addEventListener('submit', (event) => {
    event.preventDefault();
    void signInWithDevAccount($('dev-name').value);
  });
}

function setSigninBusy(busy, message) {
  const google = $('btn-google');
  // The local development login is only in the DOM when the build asks for it,
  // so this must never assume it is there. A null here used to throw before the
  // Google popup was ever opened, which looked to the user like the button
  // doing nothing at all.
  const devForm = $('form-dev');
  const dev = devForm ? devForm.querySelector('button[type="submit"]') : null;
  if (google) google.disabled = busy;
  const cont = $('btn-continue');
  if (cont) cont.disabled = busy;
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
/**
 * A popup is unreliable on phones: Android Chrome often blocks it, or opens it
 * and closes it without a word, which leaves a blind user with nothing to hear
 * and nothing to do. On a touch device the whole page goes to Google instead
 * and comes back signed in.
 */
function shouldUseRedirect() {
  const ua = navigator.userAgent || '';
  if (/Android|iPhone|iPad|iPod|Mobile|Silk|Opera Mini|FBAN|FBAV|Instagram/i.test(ua)) return true;
  const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  return coarse && (navigator.maxTouchPoints || 0) > 0;
}

/** Firebase's error codes, in words a person can act on. */
function friendlyAuthError(err) {
  const code = (err && err.code) || '';
  const map = {
    'auth/unauthorized-domain': 'This site is not authorised for Google sign-in. Add this domain under Authentication > Settings > Authorized domains in the Firebase console.',
    'auth/popup-closed-by-user': 'The Google window closed before sign-in finished. Try again.',
    'auth/cancelled-popup-request': 'Sign-in stopped halfway. Try again.',
    'auth/popup-blocked': 'The browser blocked the Google window.',
    'auth/network-request-failed': 'No internet connection. Check the network and try again.',
    'auth/operation-not-allowed': 'Google sign-in is not switched on for this project (Firebase console > Authentication > Sign-in method).',
    'auth/account-exists-with-different-credential': 'This email already has an account made another way.',
    'auth/too-many-requests': 'Too many attempts. Try again in a little while.',
  };
  if (map[code]) return map[code];
  const detail = err && err.message ? err.message : 'unknown error';
  return code ? `${detail} (${code})` : detail;
}

function authModuleUrl() {
  return `https://www.gstatic.com/firebasejs/${FIREBASE_VERSION}/firebase-auth.js`;
}

function lastGoogleAccount() {
  try {
    const raw = localStorage.getItem(LAST_GOOGLE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && parsed.email ? parsed : null;
  } catch {
    return null;
  }
}

function rememberGoogleAccount(user) {
  if (!user || !user.email) return;
  try {
    localStorage.setItem(
      LAST_GOOGLE_KEY,
      JSON.stringify({ email: user.email, name: user.displayName || '' }),
    );
  } catch {
    /* private mode: the button just will not appear next time */
  }
}

/**
 * The sign-in screen with one account already known: one button that says who
 * it is, and a second way in for anyone else. Nothing about the security
 * changes; the token still goes to the server and is verified there.
 */
function showContinueButton() {
  const button = $('btn-continue');
  const hint = $('continue-hint');
  const google = $('btn-google');
  if (!button || !hint || !google) return;
  const known = lastGoogleAccount();
  if (!known) {
    button.hidden = true;
    hint.hidden = true;
    google.textContent = 'Sign in with Google';
    return;
  }
  const label = known.name || known.email;
  button.textContent = `Continue as ${label}`;
  button.hidden = false;
  button.setAttribute('aria-label', `Continue as ${label}, ${known.email}`);
  hint.textContent = `Google account ${known.email}.`;
  hint.hidden = false;
  google.textContent = 'Use a different Google account';
}

/** Google Identity Services, loaded only on the sign-in screen. */
async function loadGoogleIdentity() {
  const clientId = (window.PCHAT_CONFIG && window.PCHAT_CONFIG.googleClientId) || '';
  if (!clientId) return null;
  if (window.google && window.google.accounts && window.google.accounts.id) {
    return window.google.accounts.id;
  }
  await new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GIS_SRC}"]`);
    if (existing) {
      existing.addEventListener('load', resolve, { once: true });
      existing.addEventListener('error', reject, { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = GIS_SRC;
    script.async = true;
    script.defer = true;
    script.addEventListener('load', resolve, { once: true });
    script.addEventListener('error', reject, { once: true });
    document.head.append(script);
  });
  return window.google && window.google.accounts ? window.google.accounts.id : null;
}

async function signInWithGoogleCredential(credential) {
  const { auth } = await loadFirebase();
  const { GoogleAuthProvider, signInWithCredential } = await import(authModuleUrl());
  const providerCredential = GoogleAuthProvider.credential(credential);
  const result = await signInWithCredential(auth, providerCredential);
  const user = result.user;
  const idToken = await user.getIdToken();
  rememberGoogleAccount(user);
  await completeFirebaseLogin(user.uid, idToken, user.displayName || '');
}

/**
 * One Tap: when the browser already has a Google account, Google can hand the
 * app an ID token with no chooser at all. Every failure here is silent, because
 * the two buttons below are always there to fall back on.
 */
async function startOneTap() {
  const known = lastGoogleAccount();
  if (!known || !firebaseConfigured()) return;
  try {
    const identity = await loadGoogleIdentity();
    if (!identity) return;
    const clientId = window.PCHAT_CONFIG.googleClientId;
    identity.initialize({
      client_id: clientId,
      auto_select: true,
      cancel_on_tap_outside: true,
      use_fedcm_for_prompt: true,
      login_hint: known.email,
      callback: (response) => {
        if (!response || !response.credential) return;
        setSigninBusy(true, 'Signing in with Google');
        void signInWithGoogleCredential(response.credential).catch((err) => {
          setSigninBusy(false);
          console.warn('One Tap sign-in did not complete', err);
        });
      },
    });
    identity.prompt();
  } catch (err) {
    console.warn('One Tap is not available here', err);
  }
}

async function signInWithGoogle({ fresh = false } = {}) {
  clearAlert();
  if (!firebaseConfigured()) {
    showAlert('Firebase is not configured in config.js, so Google sign-in cannot start.');
    return;
  }
  setSigninBusy(true, 'Opening Google sign-in');
  try {
    const { auth } = await loadFirebase();
    const { GoogleAuthProvider, signInWithPopup, signInWithRedirect } = await import(authModuleUrl());
    const provider = new GoogleAuthProvider();
    const known = lastGoogleAccount();
    // With a known account, hand Google the address so it does not open a list
    // of every account on the device. The other button asks for the list.
    provider.setCustomParameters(
      fresh || !known
        ? { prompt: 'select_account' }
        : { login_hint: known.email, prompt: 'select_account' },
    );

    // Popup first, on every device including phones. Chrome on Android handles
    // it, and it keeps the user on the page: a redirect leaves the app, loses
    // the live-region announcement, and depends on the browser restoring state
    // on the way back. Redirect stays below as the fallback for a browser that
    // refuses the popup.
    const credential = await signInWithPopup(auth, provider);
    const user = credential.user;
    const idToken = await user.getIdToken();
    rememberGoogleAccount(user);
    await completeFirebaseLogin(user.uid, idToken, user.displayName || '');
  } catch (err) {
    const code = (err && err.code) || '';
    // A popup that the browser refused is not a dead end: try the redirect
    // route before telling the user anything went wrong.
    const popupUnavailable =
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment' ||
      code === 'auth/web-storage-unsupported';
    if (popupUnavailable) {
      // Leave the reason in the console: on a phone the user cannot see it, but
      // whoever debugs later needs to know which route was taken and why.
      console.warn('Popup sign-in unavailable, falling back to the redirect route', { code });
      try {
        const { auth } = await loadFirebase();
        const { GoogleAuthProvider, signInWithRedirect } = await import(authModuleUrl());
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        announce('The popup closed. Taking you to Google; the chat opens when you come back.');
        rememberRedirectPending();
        await signInWithRedirect(auth, provider);
        return;
      } catch (redirectError) {
        setSigninBusy(false);
        const detail = redirectError && redirectError.message ? redirectError.message : 'unknown error';
        showAlert(`Google sign-in failed: ${friendlyAuthError(redirectError)}`);
        announce('Sign in failed');
        return;
      }
    }
    setSigninBusy(false);
    showAlert(`Google sign-in failed: ${friendlyAuthError(err)}`);
    announce('Sign in failed');
  }
}

/**
 * The other half of the redirect route: the page comes back from Google with a
 * result waiting. Runs once at boot, before the stored-session path.
 */
/**
 * The redirect leaves the page, so the app cannot know on return whether it
 * came back from Google. A one-shot marker in sessionStorage answers that,
 * and keeps the Firebase SDK (about 200 KB) off every normal page load, which
 * matters on a metered connection.
 */
function rememberRedirectPending() {
  try {
    sessionStorage.setItem(REDIRECT_PENDING_KEY, '1');
  } catch {
    /* private mode: the redirect result still resolves, it is just slower */
  }
}

function takeRedirectPending() {
  try {
    const pending = sessionStorage.getItem(REDIRECT_PENDING_KEY) === '1';
    sessionStorage.removeItem(REDIRECT_PENDING_KEY);
    return pending;
  } catch {
    return true;
  }
}

async function finishRedirectSignIn() {
  if (!firebaseConfigured()) return false;
  if (!takeRedirectPending()) return false;
  try {
    const { auth } = await loadFirebase();
    const { getRedirectResult } = await import(authModuleUrl());
    const result = await getRedirectResult(auth);
    if (!result || !result.user) {
      // We know we left for Google and came back, and still there is no
      // session. The usual reasons are the browser blocking third-party
      // storage (which Firebase needs to keep the handshake) or the page being
      // reloaded mid-flow. Say it in words, and leave the detail in the console
      // for whoever debugs it.
      const detail = {
        cookieEnabled: navigator.cookieEnabled,
        thirdPartyCookiesBlocked:
          typeof document.hasStorageAccess === 'function' ? 'unknown' : 'unknown',
        storage: (() => {
          try {
            localStorage.setItem('pchat.check', '1');
            localStorage.removeItem('pchat.check');
            return 'localStorage ok';
          } catch {
            return 'localStorage blocked';
          }
        })(),
      };
      console.warn('Redirect sign-in returned no result', detail);
      showAlert(
        'You came back from Google, but sign-in did not finish. Try again. If it keeps happening, allow third-party cookies and site data in the browser settings.',
      );
      announce('Sign-in did not finish. Try again.');
      return false;
    }
    const user = result.user;
    const idToken = await user.getIdToken();
    announce('You are back. Signing you in.');
    await completeFirebaseLogin(user.uid, idToken, user.displayName || '');
    return true;
  } catch (err) {
    showAlert(`Google sign-in failed: ${friendlyAuthError(err)}`);
    announce('Sign in failed');
    return false;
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
    $('dev-name')?.focus();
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
    const suspendedUntil =
      err instanceof ApiError && err.details && Number(err.details.suspendedUntil);
    if (suspendedUntil) {
      enterSuspended(suspendedUntil);
      return;
    }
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

async function loadFirebaseMessaging() {
  const { app } = await loadFirebase();
  const mod = await import('https://www.gstatic.com/firebasejs/11.0.2/firebase-messaging.js');
  const { getMessaging } = mod;
  return { messaging: getMessaging(app) };
}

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
  // Land on Home: that is where a notification or a report status appears, and
  // it is the first tab in the order Vikash asked for.
  showView('home');
  void loadHome();
  // An invite link opened before signing in is used the moment there is a session.
  if (pendingJoinCode) void joinFromInvite();
  renderGroupList();
  refreshNotificationsSwitch();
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
          const waitMs = Number(frame.details?.retryAfterMs ?? 0);
          const wait = waitMs > 0 ? Math.max(1, Math.ceil(waitMs / 1000)) : 0;
          announce(
            wait > 0
              ? `Too many actions at once. Try again in ${wait} second${wait === 1 ? '' : 's'}.`
              : 'Too many actions at once. Slowing down.',
          );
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

  if (calls) calls.reset();
  calls = new CallSession({
    messenger,
    announce,
    showAlert,
    // The same Sounds instance the message sounds use, so the ring, answer,
    // end and mute tones are all the files the app ships with.
    playSound: (name) => sounds.play(name),
    getAccountId: () => state.session && state.session.accountId,
    getPeerName: peerName,
    getPeerId: () => state.currentPeer,
    // TURN credentials come from our own server, never from this file.
    getIceServers: async () => {
      const result = await api.request('/api/v1/turn/credentials');
      return result && result.iceServers;
    },
  });
  calls.attach();
  // Diagnostics hook: the call test harness (and a curious user with the console
  // open) can read live connection stats from here. Nothing depends on it.
  window.__pchatCalls = calls;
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
  if (calls) calls.reset();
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
  refreshComposerButton();
}

function closeChat() {
  closeChatMenu({ focusButton: false });
  closeConfirm({ focusBack: false });
  closeChatSearch();
  void discardPendingMedia();
  stopPlayback();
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
    // baseId is the client's own id and is always present; messageId only
    // exists once the server has accepted the message.
    item.dataset.messageId = message.baseId;
    item.id = `msg-${message.baseId}`;
    item.tabIndex = -1;

    const who = message.direction === 'out' ? 'You' : name;
    const summary = mediaSummary(message);
    const spoken = message.direction === 'out'
      ? `${who}, ${formatTime(message.sentAt)}, ${stateWord(message)}: ${summary}`
      : `${who}, ${formatTime(message.sentAt)}: ${summary}`;
    item.setAttribute('aria-label', spoken);

    const payload = parsePollPayload(message.text);
    if (payload && payload.kind === 'vote') {
      // A vote is counted, not shown: it would only be noise in the log.
      continue;
    }

    let bubble;
    if (message.media) {
      bubble = renderMediaBubble(message, name);
    } else if (payload && payload.kind === 'poll') {
      bubble = renderPollBubble(payload.poll, message, peerId);
    } else {
      bubble = document.createElement('p');
      bubble.className = 'bubble';
      bubble.textContent = message.text;
    }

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

  // A call control message (offer, answer, ICE candidate, hang-up) travels as an
  // ordinary sealed envelope. It is for the call module, never for the chat log.
  if (calls && calls.handleControl(peerId, message.text)) return;
  // A group key travels as a sealed control message and never enters a chat log.
  if (handleGroupControl(peerId, message.text)) return;
  addMessageToChat(peerId, {
    baseId: message.baseId,
    peerId,
    direction: 'in',
    text: message.text,
    media: message.media || null,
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
    announce(`${peerName(peerId)} ${message.media ? `sent ${mediaSummary(message)}` : `says: ${message.text}`}`);
  } else {
    const count = (state.unread.get(peerId) || 0) + 1;
    state.unread.set(peerId, count);
    renderList();
    announce(
      message.media
        ? `New ${mediaSummary(message)} from ${peerName(peerId)}`
        : `New message from ${peerName(peerId)}: ${message.text}`,
    );
  }
}

// -------------------------------------------------------------------- people ---

/** Every account on this server, for the admin. */
async function loadPeople() {
  const status = $('people-status');
  if (status) status.textContent = 'Loading the people on this server.';
  try {
    const result = await api.adminAccounts();
    state.people = result.accounts || [];
    renderPeople();
    renderBannedPeople();
    try {
      const reports = await api.allReports();
      state.reports = (reports && reports.reports) || [];
    } catch {
      state.reports = [];
    }
    renderReportedPeople();
    const count = state.people.length;
    if (status) {
      status.textContent = `${count} account${count === 1 ? '' : 's'}.`;
    }
    announce(`${count} account${count === 1 ? '' : 's'} on this server.`);
  } catch (err) {
    const text =
      err instanceof ApiError && err.status === 403
        ? 'Only the app admin can see this list.'
        : `The list could not be loaded: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  }
}

function personLabel(person) {
  const name = person.name || 'No name yet';
  const marks = [];
  if (person.verified) marks.push('verified');
  if (person.banned) marks.push('banned');
  return marks.length ? `${name}, ${marks.join(', ')}` : name;
}

function renderPeople() {
  const list = $('people-list');
  if (!list) return;
  list.textContent = '';
  const me = state.session && state.session.accountId;
  const people = state.people || [];
  if (people.length === 0) {
    const item = document.createElement('li');
    item.className = 'note';
    item.textContent = 'No accounts to show.';
    list.append(item);
    return;
  }
  for (const person of people) {
    const item = document.createElement('li');
    item.className = 'person';
    const name = person.name || 'No name yet';
    const heading = document.createElement('p');
    heading.className = 'person-name';
    heading.textContent = personLabel(person);
    item.append(heading);

    const meta = document.createElement('p');
    meta.className = 'hint';
    const devices = Number(person.devices) || 0;
    meta.textContent = `Account ${String(person.accountId).slice(0, 8)}, ${devices} device${devices === 1 ? '' : 's'}`;
    item.append(meta);

    const actions = document.createElement('div');
    actions.className = 'person-actions';

    const banButton = document.createElement('button');
    banButton.type = 'button';
    banButton.textContent = person.banned ? 'Remove the ban' : 'Ban';
    banButton.setAttribute('aria-label', `${person.banned ? 'Remove the ban on' : 'Ban'} ${name}`);
    banButton.addEventListener('click', () => void setPersonBan(person, !person.banned));
    actions.append(banButton);

    const verifyButton = document.createElement('button');
    verifyButton.type = 'button';
    verifyButton.textContent = person.verified ? 'Remove the badge' : 'Give the verified badge';
    verifyButton.setAttribute(
      'aria-label',
      `${person.verified ? 'Remove the verified badge from' : 'Give the verified badge to'} ${name}`,
    );
    verifyButton.addEventListener('click', () => void setPersonVerified(person, !person.verified));
    actions.append(verifyButton);

    if (person.accountId !== me) {
      const deleteButton = document.createElement('button');
      deleteButton.type = 'button';
      deleteButton.textContent = 'Delete this account';
      deleteButton.setAttribute('aria-label', `Delete ${name} for good`);
      deleteButton.addEventListener('click', () => confirmDeletePerson(person));
      actions.append(deleteButton);
    }

    item.append(actions);
    list.append(item);
  }
}

/** Who is banned right now. */
function renderBannedPeople() {
  const list = $('people-banned');
  const empty = $('people-banned-empty');
  if (!list) return;
  list.textContent = '';
  const banned = (state.people || []).filter((person) => person.banned);
  if (empty) empty.hidden = banned.length > 0;
  for (const person of banned) {
    const item = document.createElement('li');
    item.className = 'notice';
    const name = document.createElement('p');
    name.className = 'notice-title';
    name.textContent = person.name || 'No name yet';
    const meta = document.createElement('p');
    meta.className = 'notice-meta';
    meta.textContent = `Account ${String(person.accountId).slice(0, 8)}. Banned.`;
    const actions = document.createElement('div');
    actions.className = 'person-actions';
    const unban = document.createElement('button');
    unban.type = 'button';
    unban.textContent = 'Remove the ban';
    unban.setAttribute('aria-label', `Remove the ban on ${person.name || 'this account'}`);
    unban.addEventListener('click', () => void setPersonBan(person, false));
    actions.append(unban);
    item.append(name, meta, actions);
    list.append(item);
  }
}

/** Who has been reported, how often, and where it happened. */
function renderReportedPeople() {
  const list = $('people-reported');
  const empty = $('people-reported-empty');
  if (!list) return;
  list.textContent = '';
  const byTarget = new Map();
  for (const report of state.reports || []) {
    const key = report.targetAccountId;
    if (!key) continue;
    const entry = byTarget.get(key) || {
      name: report.targetName || 'a deleted account',
      count: 0,
      places: new Set(),
      last: 0,
    };
    entry.count += 1;
    const where = report.context
      ? report.context
      : report.scope === 'message'
        ? 'a message in a chat'
        : 'a chat';
    entry.places.add(where);
    entry.last = Math.max(entry.last, Number(report.createdAt) || 0);
    byTarget.set(key, entry);
  }
  const rows = [...byTarget.entries()].sort((a, b) => b[1].last - a[1].last);
  if (empty) empty.hidden = rows.length > 0;
  for (const [accountId, entry] of rows) {
    const item = document.createElement('li');
    item.className = 'notice';
    const title = document.createElement('p');
    title.className = 'notice-title';
    title.textContent = entry.name;
    const meta = document.createElement('p');
    meta.className = 'notice-meta';
    const places = [...entry.places].join(', ');
    meta.textContent = `${entry.count} report${entry.count === 1 ? '' : 's'} — in ${places}. Last on ${formatNoticeDate(entry.last)}.`;
    item.setAttribute('aria-label', `${entry.name}: ${meta.textContent}`);
    item.append(title, meta);
    list.append(item);
  }
}

async function setPersonBan(person, banned) {
  const name = person.name || 'This account';
  const status = $('people-status');
  try {
    if (banned) await api.adminBan(person.accountId);
    else await api.adminUnban(person.accountId);
    const text = banned
      ? `${name} is banned. They cannot sign in until you remove the ban.`
      : `The ban on ${name} is gone. They can sign in again.`;
    if (status) status.textContent = text;
    announce(text);
    await loadPeople();
  } catch (err) {
    const text = `That did not go through: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  }
}

async function setPersonVerified(person, verified) {
  const name = person.name || 'This account';
  const status = $('people-status');
  try {
    if (verified) await api.adminVerify(person.accountId);
    else await api.adminUnverify(person.accountId);
    const text = verified ? `${name} now has the verified badge.` : `${name} no longer has the badge.`;
    if (status) status.textContent = text;
    announce(text);
    await loadPeople();
  } catch (err) {
    const text = `That did not go through: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  }
}

function confirmDeletePerson(person) {
  const name = person.name || 'this account';
  askConfirm({
    title: `Delete ${name} for good?`,
    text:
      `This cannot be undone. It removes the account and its name. ` +
      `It removes its devices and keys. ` +
      `It removes the people it blocked, and who blocked it. ` +
      `It removes it from every group it is in. ` +
      `It removes the reports about it. ` +
      `Messages it already sent stay on other people's phones, and nobody can delete those.`,
    yesLabel: `Delete ${name}`,
    onYes: async () => {
      const status = $('people-status');
      try {
        await api.adminDeleteAccount(person.accountId);
        closeConfirm({ focusBack: false });
        const text = `${name} is deleted.`;
        if (status) status.textContent = text;
        announce(text);
        await loadPeople();
        $('people-title')?.focus();
      } catch (err) {
        const text = `The account was not deleted: ${(err && err.message) || 'unknown error'}.`;
        if (status) status.textContent = text;
        announce(text);
      }
    },
  });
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
  $('btn-google').addEventListener('click', () => void signInWithGoogle({ fresh: true }));
  const continueButton = $('btn-continue');
  if (continueButton) {
    continueButton.addEventListener('click', () => void signInWithGoogle({ fresh: false }));
  }
  // The local development login is loaded after this pass on a local build, so
  // its handler lives in its own function and runs from both places.
  wireDevLogin();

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

  wireTabs();
  $('btn-home-refresh').addEventListener('click', () => void loadHome());
  $('btn-group-create').addEventListener('click', () => openGroupCreate());
  $('btn-group-create-close').addEventListener('click', () => closeGroupCreate());
  $('form-group-create').addEventListener('submit', (event) => void submitGroupCreate(event));
  $('btn-groups-refresh').addEventListener('click', () => {
    renderGroupList();
    setGroupsStatus('Groups refreshed.');
    announce('Groups refreshed.');
  });
  $('btn-group-back').addEventListener('click', () => {
    state.currentGroup = null;
    showView('groups');
    renderGroupList();
  });
  $('btn-group-record').addEventListener('click', () => {
    state.recordTarget = 'group';
    if (recorder) {
      void finishRecording();
      return;
    }
    void beginRecording('tap');
  });
  $('btn-group-attach').addEventListener('click', () => setGroupAttachMenuOpen($('group-attach-menu').hidden));
  $('btn-group-attach-close').addEventListener('click', () => setGroupAttachMenuOpen(false));
  $('btn-group-document').addEventListener('click', () => {
    setGroupAttachMenuOpen(false);
    $('group-file').click();
  });
  $('btn-group-gallery').addEventListener('click', () => {
    setGroupAttachMenuOpen(false);
    $('group-video-input').click();
  });
  $('btn-group-audio').addEventListener('click', () => {
    setGroupAttachMenuOpen(false);
    state.recordTarget = 'group';
    if (recorder) void finishRecording();
    else void beginRecording('tap');
  });
  $('btn-group-poll').addEventListener('click', () => {
    setGroupAttachMenuOpen(false);
    state.pollTarget = 'group';
    openPollForm();
  });
  $('btn-group-camera').addEventListener('click', () => {
    state.mediaTarget = 'group';
    $('btn-video').click();
  });
  $('group-video-input').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) void sendGroupFile(file);
  });
  $('group-file').addEventListener('change', (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) void sendGroupFile(file);
  });
  $('form-group-send').addEventListener('submit', (event) => {
    event.preventDefault();
    if ((($('group-composer').value || '').trim()).length === 0) {
      state.recordTarget = 'group';
      if (recorder) void finishRecording();
      else void beginRecording('tap');
      return;
    }
    void sendGroupMessage();
  });
  $('group-composer').addEventListener('input', () => refreshGroupComposerButton());
  $('group-composer').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void sendGroupMessage();
    }
  });
  $('btn-group-menu').addEventListener('click', () => {
    const menu = $('group-menu');
    const open = Boolean(menu && menu.hidden);
    // The admin-only action is decided here too, so it is never stale.
    const adminWrap = $('group-admin-delete-wrap');
    if (adminWrap) adminWrap.hidden = !isAdminAccount;
    const openGroup = knownGroups()[state.currentGroup];
    const report = $('btn-group-report');
    if (report && openGroup) {
      const canReport = openGroup.createdBy && openGroup.createdBy !== state.session.accountId;
      report.hidden = !canReport;
      report.parentElement.hidden = !canReport;
    }
    if (menu) menu.hidden = !open;
    $('btn-group-menu').setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      announce('More options open.');
      $('btn-group-members').focus();
    }
  });
  $('btn-group-menu-close').addEventListener('click', () => {
    $('group-menu').hidden = true;
  const adminDeleteWrap = $('group-admin-delete-wrap');
  if (adminDeleteWrap) adminDeleteWrap.hidden = !isAdminAccount;
    $('btn-group-menu').setAttribute('aria-expanded', 'false');
    $('btn-group-menu').focus();
    announce('More options closed.');
  });
  $('btn-group-members').addEventListener('click', () => showGroupMembers());
  $('btn-group-add-people').addEventListener('click', () => openGroupAddPeople());
  $('btn-group-admin-delete')?.addEventListener('click', () => confirmAdminDeleteGroup());
  $('btn-group-clear-chat')?.addEventListener('click', () => clearCurrentGroupChat());
  $('btn-group-rename').addEventListener('click', () => openGroupRename());
  $('btn-group-rename-save').addEventListener('click', () => void saveGroupRename());
  $('btn-group-rename-close').addEventListener('click', () => closeGroupRename());
  $('btn-group-report').addEventListener('click', () => reportCurrentGroup());
  $('btn-group-add-close').addEventListener('click', () => closeGroupAddPeople());
  $('btn-group-invite')?.addEventListener('click', () => void openGroupInvite());
  $('btn-group-invite-close')?.addEventListener('click', () => closeGroupInvite());
  $('btn-group-invite-copy')?.addEventListener('click', () => void copyInviteLink());
  $('btn-group-invite-new')?.addEventListener('click', () => void rotateInviteLink());
  $('btn-group-requests')?.addEventListener('click', () => {
    const panel = $('group-requests-panel');
    if (!panel) return;
    panel.hidden = false;
    announce('Join requests open.');
    void loadJoinRequests().then(() => $('group-requests-title')?.focus());
  });
  $('btn-group-requests-close')?.addEventListener('click', () => {
    const panel = $('group-requests-panel');
    if (panel) panel.hidden = true;
    $('btn-group-requests')?.focus();
    announce('Join requests closed.');
  });
  $('btn-join-group')?.addEventListener('click', () => void joinFromInvite());
  $('btn-group-add-submit').addEventListener('click', () => void submitAddPeople());
  $('btn-group-leave').addEventListener('click', () => leaveCurrentGroup());

  $('btn-notifications').addEventListener('click', () => toggleNotifications());

  $('btn-announce-open').addEventListener('click', () => openAnnounceComposer());
  $('btn-announce-close').addEventListener('click', () => closeAnnounceComposer());
  $('announce-compose').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeAnnounceComposer();
    }
  });
  $('form-announce').addEventListener('submit', (event) => void sendAnnouncement(event));
  $('btn-chat-menu').addEventListener('click', () => {
    const menu = $('chat-menu');
    setChatMenuOpen(Boolean(menu && menu.hidden));
  });
  $('btn-chat-menu-close').addEventListener('click', () => closeChatMenu());
  $('chat-menu').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeChatMenu();
    }
  });
  $('btn-report-chat').addEventListener('click', () => void reportCurrent('chat'));
  $('btn-report-message').addEventListener('click', () => void reportCurrent('message'));
  $('btn-block-peer').addEventListener('click', () => void blockCurrentPeer());
  $('btn-clear-chat').addEventListener('click', () => clearCurrentChat());
  $('btn-search-chat').addEventListener('click', () => openChatSearch());
  $('btn-confirm-yes').addEventListener('click', () => {
    const action = pendingConfirm;
    pendingConfirm = null;
    if (typeof action === 'function') void action();
  });
  $('btn-confirm-no').addEventListener('click', () => closeConfirm());
  $('confirm-panel').addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeConfirm();
    }
  });
  $('chat-search').addEventListener('input', () => runChatSearch());
  $('btn-search-close').addEventListener('click', () => closeChatSearch());
  $('btn-signout-profile').addEventListener('click', () => $('btn-signout').click());

  $('btn-back').addEventListener('click', () => closeChat());

  $('form-send').addEventListener('submit', (event) => {
    event.preventDefault();
    if ((($('composer').value || '').trim()).length === 0) {
      // The same button, doing the other job: an empty box means voice.
      toggleRecordingByTap();
      return;
    }
    void sendCurrentMessage();
  });

  wireMediaEvents();

  $('composer').addEventListener('input', () => refreshComposerButton());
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

// ------------------------------------------------------------------- tabs ---

const TAB_VIEWS = ['home', 'list', 'groups', 'people', 'profile'];

function syncTabs(name) {
  for (const view of TAB_VIEWS) {
    const button = $(`tab-${view === 'list' ? 'chats' : view}`);
    if (!button) continue;
    const selected = view === name;
    button.setAttribute('aria-selected', selected ? 'true' : 'false');
    button.tabIndex = selected ? 0 : -1;
  }
}

function wireTabs() {
  for (const [id, view] of [['tab-home', 'home'], ['tab-chats', 'list'], ['tab-groups', 'groups'], ['tab-people', 'people'], ['tab-profile', 'profile']]) {
    const button = $(id);
    if (!button) continue;
    button.addEventListener('click', () => {
      showView(view);
      if (view === 'home') void loadHome();
      if (view === 'groups') {
        renderGroupList();
        setGroupsStatus('');
      }
      if (view === 'profile') showAccountId();
      if (view === 'people') void loadPeople();
    });
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const order = ['tab-home', 'tab-chats', 'tab-groups', 'tab-people', 'tab-profile'];
      const at = order.indexOf(id);
      const nextId = order[(at + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length];
      $(nextId)?.focus();
    });
  }
}

$('btn-people-refresh')?.addEventListener('click', () => void loadPeople());
$('btn-suspend-1h')?.addEventListener('click', () => void suspendFor(60 * 60 * 1000));
$('btn-suspend-2h')?.addEventListener('click', () => void suspendFor(2 * 60 * 60 * 1000));
$('btn-suspend-10h')?.addEventListener('click', () => void suspendFor(10 * 60 * 60 * 1000));
$('btn-suspend-custom')?.addEventListener('click', () => suspendUntilPicked());
$('btn-suspend-close')?.addEventListener('click', () => closeSuspendPanel());

// Home: the notification list sits behind its own button, and More options is
// its own panel (empty for now, admin controls and settings go there later).
$('btn-home-notifications')?.addEventListener('click', () => {
  const panel = $('home-notifications');
  const button = $('btn-home-notifications');
  if (!panel) return;
  const open = panel.hidden;
  panel.hidden = !open;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    announce('Notifications open.');
    $('announcement-list')?.focus();
  } else {
    announce('Notifications closed.');
    button.focus();
  }
});

$('btn-home-more')?.addEventListener('click', () => {
  const panel = $('home-more-panel');
  const button = $('btn-home-more');
  if (!panel) return;
  refreshNotificationsSwitch();
  const open = panel.hidden;
  panel.hidden = !open;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    announce('More options open.');
    $('home-more-title')?.focus();
  } else {
    announce('More options closed.');
    button.focus();
  }
});

$('btn-home-more-close')?.addEventListener('click', () => {
  const panel = $('home-more-panel');
  if (panel) panel.hidden = true;
  $('btn-home-more')?.setAttribute('aria-expanded', 'false');
  $('btn-home-more')?.focus();
  announce('More options closed.');
});

function showAccountId() {
  const node = $('profile-account');
  if (!node) return;
  const accountId = state.session && state.session.accountId;
  node.textContent = accountId
    ? `Your account id is ${accountId}. Give it to the app admin if you want to send notifications.`
    : '';
}

// ------------------------------------------------------------------- home ---

let homeLoaded = false;
let seenAnnouncements = new Set();
let isAdminAccount = false;
// Groups: which one is open, and the decrypted messages per group.
state.currentGroup = null;
state.groupMessages = new Map();
// The sealed entries themselves, so this device can pass history to a peer.
state.groupRaw = new Map();
// The admin's People screen.
state.people = [];
// Reports, for the admin's "Reported people" list.
state.reports = [];
// Which member answered the history sync for a group, so the line can say so.
state.groupHistorySource = new Map();

function formatNoticeDate(ms) {
  if (!ms) return '';
  try {
    return new Date(ms).toLocaleString(undefined, {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

const REPORT_STATUS_TEXT = {
  pending: 'pending review',
  reviewed: 'reviewed',
  actioned: 'action taken',
};

function renderAnnouncements(announcements) {
  const list = $('announcement-list');
  const empty = $('home-empty');
  if (!list) return;
  list.textContent = '';
  if (empty) empty.hidden = announcements.length > 0;

  for (const announcement of announcements) {
    const item = document.createElement('li');
    item.className = 'notice';

    const title = document.createElement('p');
    title.className = 'notice-title';
    title.textContent = announcement.title;

    const meta = document.createElement('p');
    meta.className = 'notice-meta';
    meta.textContent = `From the app admin, ${formatNoticeDate(announcement.createdAt)}`;

    const body = document.createElement('p');
    body.className = 'notice-body';
    body.textContent = announcement.message;

    item.setAttribute(
      'aria-label',
      `Notification: ${announcement.title}. ${announcement.message}. Sent ${formatNoticeDate(announcement.createdAt)}.`,
    );
    item.append(title, meta, body);
    list.append(item);
  }
}

function renderReports(reports) {
  const list = $('report-list');
  const empty = $('reports-empty');
  if (!list) return;
  list.textContent = '';
  if (empty) empty.hidden = reports.length > 0;

  for (const report of reports) {
    const item = document.createElement('li');
    item.className = 'notice';

    const status = REPORT_STATUS_TEXT[report.status] || report.status;
    const what = report.scope === 'message' ? 'a message' : 'a chat';
    const line = document.createElement('p');
    line.className = 'notice-title';
    line.textContent = `You reported ${what} on ${formatNoticeDate(report.createdAt)}`;

    const state_ = document.createElement('p');
    state_.className = 'notice-meta';
    state_.textContent = `Status: ${status}`;

    item.setAttribute('aria-label', `${line.textContent}. Status ${status}.`);
    item.append(line, state_);
    list.append(item);
  }
}

/**
 * The announcement form is one button until the admin wants it: Home stays a
 * list of what happened, not a form. Opening moves the focus to the Title field
 * and closing puts it back on the button, so a keyboard user never has to hunt
 * for where they are.
 */
function setAnnounceComposerAvailable(available) {
  const wrap = $('announce-open-wrap');
  if (wrap) wrap.hidden = !available;
  if (!available) closeAnnounceComposer({ focusButton: false });
}

function openAnnounceComposer() {
  const panel = $('announce-compose');
  const button = $('btn-announce-open');
  if (!panel) return;
  panel.hidden = false;
  if (button) button.setAttribute('aria-expanded', 'true');
  announce('Form open. Type a title and a message, then press Send to everyone.');
  $('announce-subject')?.focus();
}

function closeAnnounceComposer({ focusButton = true } = {}) {
  const panel = $('announce-compose');
  const button = $('btn-announce-open');
  if (!panel || panel.hidden) {
    if (button) button.setAttribute('aria-expanded', 'false');
    return;
  }
  panel.hidden = true;
  if (button) {
    button.setAttribute('aria-expanded', 'false');
    if (focusButton) button.focus();
  }
  if (focusButton) announce('Form closed.');
}

function setHomeMoreAvailable(available) {
  // One button only: the one in the Home header. It is the same for everyone,
  // so an admin sees the panel and everyone else does not see a second copy.
  const button = $('btn-home-more');
  if (button) button.hidden = !available;
  if (!available) setHomeMoreOpen(false);
}

function setHomeMoreOpen(open, { focusButton = true } = {}) {
  const panel = $('home-more-panel');
  const button = $('btn-home-more');
  if (!panel) return;
  panel.hidden = !open;
  if (button) button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    const first = panel.querySelector('button');
    announce('More options open.');
    (first || button)?.focus();
  } else if (focusButton && button) {
    button.focus();
    announce('More options closed.');
  }
}

function renderAdminQueue(reports) {
  const list = $('admin-report-list');
  const empty = $('admin-queue-empty');
  if (!list) return;
  list.textContent = '';
  if (empty) empty.hidden = reports.length > 0;

  for (const report of reports) {
    const item = document.createElement('li');
    item.className = 'notice';

    const target = report.targetName || 'a deleted account';
    const reporter = report.reporterName || 'someone';
    const what = report.scope === 'message' ? 'a message' : 'the chat';
    const status = REPORT_STATUS_TEXT[report.status] || report.status;

    const heading = document.createElement('p');
    heading.className = 'notice-title';
    heading.textContent = `Report about ${what} with ${target}`;

    const meta = document.createElement('p');
    meta.className = 'notice-meta';
    meta.textContent = `Reported by ${reporter} on ${formatNoticeDate(report.createdAt)}. Status: ${status}.`;

    const row = document.createElement('div');
    row.className = 'row';

    const open = document.createElement('button');
    open.type = 'button';
    open.textContent = `Open the chat with ${target}`;
    open.addEventListener('click', () => {
      if (typeof report.targetAccountId !== 'string') return;
      void openChat(report.targetAccountId);
    });

    const reviewed = document.createElement('button');
    reviewed.type = 'button';
    reviewed.textContent = 'Mark as reviewed';
    reviewed.disabled = report.status !== 'pending';
    reviewed.addEventListener('click', () => void markReport(report.id, 'reviewed'));

    const actioned = document.createElement('button');
    actioned.type = 'button';
    actioned.textContent = 'Mark action taken';
    actioned.disabled = report.status === 'actioned';
    actioned.addEventListener('click', () => void markReport(report.id, 'actioned'));

    const suspend = document.createElement('button');
    suspend.type = 'button';
    suspend.textContent = 'Suspend this account';
    suspend.addEventListener('click', () =>
      openSuspendPanel({ accountId: report.targetAccountId, name: target }),
    );

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.textContent = 'Delete this account';
    remove.addEventListener('click', () =>
      confirmDeleteReported({ accountId: report.targetAccountId, name: target }),
    );

    row.append(open, reviewed, actioned, suspend, remove);
    item.append(heading, meta, row);
    item.setAttribute(
      'aria-label',
      `${heading.textContent}. ${meta.textContent}`,
    );
    list.append(item);
  }
}

let suspendTarget = null;

/** The suspension form, opened from a report row. */
function openSuspendPanel({ accountId, name }) {
  const panel = $('suspend-panel');
  if (!panel || !accountId) return;
  suspendTarget = { accountId, name: name || 'this account' };
  $('suspend-who').textContent = `Suspending ${suspendTarget.name}.`;
  $('suspend-status').textContent = '';
  $('suspend-until').value = '';
  panel.hidden = false;
  announce(`Suspend ${suspendTarget.name}. Choose 1 hour, 2 hours, 10 hours, or a date and time.`);
  $('btn-suspend-1h').focus();
}

function closeSuspendPanel({ focusBack = true } = {}) {
  const panel = $('suspend-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  suspendTarget = null;
  if (focusBack) $('admin-queue-status')?.focus();
}

async function suspendFor(ms) {
  if (!suspendTarget) return;
  const until = Date.now() + ms;
  await applySuspension(until);
}

async function applySuspension(until) {
  if (!suspendTarget) return;
  const { accountId, name } = suspendTarget;
  const status = $('suspend-status');
  if (!Number.isFinite(until) || until <= Date.now()) {
    const text = 'Pick a time in the future.';
    if (status) status.textContent = text;
    announce(text);
    return;
  }
  try {
    await api.adminSuspend(accountId, until);
    const when = new Date(until).toLocaleString();
    const text = `${name} is suspended until ${when}.`;
    if (status) status.textContent = text;
    announce(text);
    closeSuspendPanel({ focusBack: false });
    await loadHome();
  } catch (err) {
    const text = `The account was not suspended: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  }
}

function suspendUntilPicked() {
  const value = $('suspend-until').value;
  if (!value) {
    const text = 'Pick a date and time first.';
    $('suspend-status').textContent = text;
    announce(text);
    $('suspend-until').focus();
    return;
  }
  const until = new Date(value).getTime();
  void applySuspension(until);
}

/** Deleting the account a report is about, from the queue. */
function confirmDeleteReported({ accountId, name }) {
  if (!accountId) return;
  askConfirm({
    title: `Delete ${name} for good?`,
    text:
      `This cannot be undone. It removes the account and its name. ` +
      `It removes its devices and keys. ` +
      `It removes the people it blocked, and who blocked it. ` +
      `It removes it from every group it is in. ` +
      `It removes the reports about it. ` +
      `Messages it already sent stay on other people's phones, and nobody can delete those.`,
    yesLabel: `Delete ${name}`,
    onYes: async () => {
      try {
        await api.adminDeleteAccount(accountId);
        closeConfirm({ focusBack: false });
        announce(`${name} is deleted.`);
        await loadHome();
      } catch (err) {
        const text = `The account was not deleted: ${(err && err.message) || 'unknown error'}.`;
        const line = $('admin-queue-status');
        if (line) line.textContent = text;
        announce(text);
      }
    },
  });
}

async function markReport(reportId, status) {
  const line = $('admin-queue-status');
  try {
    await api.setReportStatus(reportId, status);
    const text = status === 'reviewed' ? 'Report marked as reviewed.' : 'Report marked as action taken.';
    if (line) line.textContent = text;
    announce(text);
    await loadHome();
  } catch (err) {
    const text = `The report could not be updated: ${(err && err.message) || 'unknown error'}.`;
    if (line) line.textContent = text;
    announce(text);
  }
}

/**
 * The whole app closes for a suspended account: every view, every panel and the
 * tab bar go away, and one line says until when. api.js calls this from the
 * first 403 it sees, so it lands wherever the person happens to be.
 */
function enterSuspended(until) {
  const when = new Date(Number(until)).toLocaleString();
  const text = `This account is suspended until ${when}. The app stays closed until then.`;
  for (const el of document.querySelectorAll('.view')) el.hidden = true;
  for (const el of document.querySelectorAll('.panel')) el.hidden = true;
  const tabs = $('tabs');
  if (tabs) tabs.hidden = true;
  const line = $('suspended-line');
  if (line) line.textContent = text;
  const view = $('view-suspended');
  if (view) view.hidden = false;
  const title = $('suspended-title');
  if (title) title.focus();
  announce(text);
}

window.__pchatSuspended = (until) => enterSuspended(until);

async function loadHome() {
  if (!state.session) return;
  const status = $('home-status');
  if (status) status.textContent = 'Loading notifications.';
  try {
    const [feed, mine, me] = await Promise.all([
      api.listAnnouncements(),
      api.myReports(),
      api.whoAmI(),
    ]);
    if (me && Number(me.suspendedUntil)) {
      const when = new Date(Number(me.suspendedUntil)).toLocaleString();
      const text = `This account is suspended until ${when}. The app stays closed until then.`;
      if (status) status.textContent = text;
      announce(text);
    }
    isAdminAccount = Boolean(me && me.isAdmin);
    const peopleTab = $('tab-people');
    if (peopleTab) peopleTab.hidden = !isAdminAccount;
    setAnnounceComposerAvailable(isAdminAccount);

    setHomeMoreAvailable(isAdminAccount);
    const queue = $('admin-queue');
    if (queue) queue.hidden = !isAdminAccount;
    if (isAdminAccount) {
      try {
        const all = await api.allReports();
        renderAdminQueue((all && all.reports) || []);
      } catch (err) {
        renderAdminQueue([]);
        const line = $('admin-queue-status');
        if (line) line.textContent = `The report queue could not be loaded: ${(err && err.message) || 'unknown error'}.`;
      }
    }

    const announcements = (feed && feed.announcements) || [];
    const fresh = announcements.filter((item) => !seenAnnouncements.has(item.id));
    renderAnnouncements(announcements);
    renderReports((mine && mine.reports) || []);

    if (homeLoaded && fresh.length > 0) {
      const latest = fresh[0];
      announce(`New notification: ${latest.title}. ${latest.message}`);
    }
    seenAnnouncements = new Set(announcements.map((item) => item.id));
    homeLoaded = true;
    if (status) {
      status.textContent = announcements.length
        ? `${announcements.length} notification${announcements.length === 1 ? '' : 's'}.`
        : 'No notifications yet.';
    }
  } catch (err) {
    const message = `The notifications could not be loaded: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = message;
    announce(message);
  }
}

async function sendAnnouncement(event) {
  event.preventDefault();
  const title = $('announce-subject').value.trim();
  const message = $('announce-body').value.trim();
  const status = $('announce-status');
  if (!title || !message) {
    if (status) status.textContent = 'A notification needs a title and a message.';
    announce('A notification needs a title and a message.');
    return;
  }
  $('btn-announce-send').disabled = true;
  if (status) status.textContent = 'Sending to everyone.';
  try {
    await api.createAnnouncement({ title, message });
    $('announce-subject').value = '';
    $('announce-body').value = '';
    if (status) status.textContent = 'Sent to everyone.';
    announce('Notification sent to everyone.');
    await loadHome();
    closeAnnounceComposer();
  } catch (err) {
    const text = `The notification was not sent: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  } finally {
    $('btn-announce-send').disabled = false;
  }
}

async function reportCurrent(scope) {
  const peerId = state.currentPeer;
  const status = $('report-status');
  if (!peerId) {
    announce('Open a chat before reporting');
    return;
  }
  let messageId = null;
  if (scope === 'message') {
    const messages = state.messages.get(peerId) || [];
    const last = messages[messages.length - 1];
    if (!last) {
      const text = 'There is no message in this chat to report yet.';
      if (status) status.textContent = text;
      announce(text);
      return;
    }
    messageId = last.messageId || last.baseId;
  }
  try {
    await api.createReport({ targetAccountId: peerId, scope, messageId });
    const text = 'Report sent. Its status shows on the Home tab.';
    if (status) status.textContent = text;
    announce(text);
    if ($('view-home') && !$('view-home').hidden) await loadHome();
  } catch (err) {
    const text = `The report was not sent: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  }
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

  // Local development login: its markup is not in this page at all. A local
  // test build asks for dev-login.html, which the live site does not ship, so
  // the live DOM has nothing for a stranger to unhide. The server refuses the
  // route as well unless it runs in legacy or dual auth mode.
  if (cfg.enableDevLogin === true) {
    try {
      const response = await fetch('dev-login.html', { cache: 'no-store' });
      if (response.ok) {
        const holder = document.createElement('div');
        holder.innerHTML = await response.text();
        const panel = holder.querySelector('#dev-login');
        const signin = $('view-signin');
        if (panel && signin) {
          signin.append(panel);
          wireDevLogin();
        }
      }
    } catch {
      /* a local-only convenience; the Google buttons do not depend on it */
    }
  }

  // Wired after the local login exists, so its submit handler is attached in
  // the same pass as every other control.
  wireEvents();
  refreshComposerButton();


  const configCheck = validateFirebaseConfig();
  if (configCheck.ok) {
    $('firebase-block').hidden = false;
    $('firebase-missing').hidden = true;
    // One account already used this device: offer it by name, and let Google
    // hand the app a token with no chooser at all when it can.
    showContinueButton();
    void startOneTap();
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

  // Coming back from the Google redirect page: finish that before anything
  // else, so the user lands straight in the chat list.
  if (await finishRedirectSignIn()) return;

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

  // An invite link has to show what it is for before anyone signs in.
  const inviteCode = joinCodeFromHash();
  if (inviteCode) {
    void openJoinPage(inviteCode);
    return;
  }
  showView('signin');
}

void boot();

// An invite link is a hash: /#join/<code>. It has to work before signing in,
// because the page shows what the link is for first.
if (joinCodeFromHash()) void openJoinPage(joinCodeFromHash());
window.addEventListener('hashchange', () => {
  const code = joinCodeFromHash();
  if (code) void openJoinPage(code);
});

// ==========================================================================
// Voice and video messages
//
// Everything here follows one rule: a blind user drives the app with TalkBack,
// so every state change is either announced in the live region or written where
// the screen reader reads it on demand, every control is a real button with a
// label, and nothing is reachable only by touch. The one exception is
// deliberate: while the microphone is open the app says nothing at all, because
// anything the speaker plays lands in the recording. Start and stop are marked
// with a tone instead.
// ==========================================================================

function formatClock(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/** An attachment: one button that decrypts it and hands the file to the browser. */
function renderFileBubble(message, name) {
  const descriptor = message.media;
  const fromText = message.direction === 'in' ? ` from ${name}` : '';
  const size = descriptor.sizeBytes ? media.formatBytes(descriptor.sizeBytes) : 'size unknown';
  const label = descriptor.name || 'attachment';

  const bubble = document.createElement('div');
  bubble.className = 'bubble media-bubble';

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = `Save ${label}`;
  button.setAttribute('aria-label', `Save file ${label}, ${size}${fromText}`);
  button.addEventListener('click', () => void downloadFileMessage(message));

  const meta = document.createElement('span');
  meta.className = 'media-meta';
  meta.setAttribute('aria-hidden', 'true');
  meta.textContent = `File · ${size}`;

  bubble.append(button, meta);
  if (message.text) {
    const caption = document.createElement('span');
    caption.className = 'media-caption';
    caption.textContent = message.text;
    bubble.append(caption);
  }
  return bubble;
}

/** Fetches, decrypts and saves one attachment. */
async function downloadFileMessage(message) {
  const descriptor = message && message.media;
  if (!descriptor) return;
  const label = descriptor.name || 'attachment';
  announce(`Getting ${label} ready to save.`);
  try {
    const cached = state.mediaCache.get(descriptor.id);
    let blob;
    if (cached && cached.blob) {
      blob = cached.blob;
    } else {
      const ciphertext = await media.downloadMedia({
        serverUrl: cfg.serverUrl || '',
        token: api.token,
        mediaId: descriptor.id,
      });
      blob = await media.openBlob(ciphertext, descriptor.key, descriptor.iv, descriptor.mime);
      state.mediaCache.set(descriptor.id, { ...(cached || {}), blob, mime: descriptor.mime });
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = label;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
    announce(`${label} saved. Your browser put it in the downloads folder.`);
  } catch (err) {
    const reason = media.mediaErrorMessage(err, 'file');
    showAlert(reason);
    announce(reason);
  }
}

/** The short spoken name of a media message: "voice message, 5 seconds". */
function mediaSummary(message) {
  const descriptor = message && message.media;
  if (!descriptor) return (message && message.text) || '';
  if (descriptor.kind === 'file') {
    const size = descriptor.sizeBytes ? `, ${media.formatBytes(descriptor.sizeBytes)}` : '';
    return `file ${descriptor.name || 'attachment'}${size}`;
  }
  const kind = descriptor.kind === 'video' ? 'video message' : 'voice message';
  const duration = descriptor.durationMs ? `, ${media.formatDuration(descriptor.durationMs)}` : '';
  return `${kind}${duration}`;
}

function renderMediaBubble(message, name) {
  const descriptor = message.media;
  if (descriptor.kind === 'file') return renderFileBubble(message, name);
  const isVideo = descriptor.kind === 'video';
  const kindText = isVideo ? 'video message' : 'voice message';
  const durationText = descriptor.durationMs ? `, ${media.formatDuration(descriptor.durationMs)}` : '';
  const fromText = message.direction === 'in' ? ` from ${name}` : '';
  const playing = playingMediaId === descriptor.id;

  const bubble = document.createElement('div');
  bubble.className = 'bubble media-bubble';

  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = `${playing ? 'Pause' : 'Play'} ${kindText}`;
  button.setAttribute(
    'aria-label',
    `${playing ? 'Pause' : 'Play'} ${kindText}${durationText}${fromText}`,
  );
  button.setAttribute('aria-pressed', playing ? 'true' : 'false');
  button.addEventListener('click', () => void playMediaMessage(message));

  const meta = document.createElement('span');
  meta.className = 'media-meta';
  meta.setAttribute('aria-hidden', 'true');
  const size = descriptor.sizeBytes ? media.formatBytes(descriptor.sizeBytes) : '';
  meta.textContent = [
    isVideo ? 'Video' : 'Voice',
    descriptor.durationMs ? formatClock(descriptor.durationMs) : 'length unknown',
    size,
  ]
    .filter(Boolean)
    .join(' · ');

  bubble.append(button, meta);
  if (message.text) {
    const caption = document.createElement('span');
    caption.className = 'media-caption';
    caption.textContent = message.text;
    bubble.append(caption);
  }
  return bubble;
}

// ------------------------------------------------------------- recording ---

function setRecordStatus(text, { live = true } = {}) {
  const element = $('recorder-status');
  if (!element) return;
  element.setAttribute('aria-live', live ? 'polite' : 'off');
  element.textContent = text;
}

/**
 * One button in the composer, like the messenger everyone already knows: it
 * says Send when there is something to send, and Record voice message when the
 * box is empty. Never both at once.
 */
function setAttachMenuOpen(open) {
  const menu = $('attach-menu');
  const button = $('btn-attach');
  if (!menu || !button) return;
  menu.hidden = !open;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    announce('What would you like to attach?');
    $('btn-attach-gallery').focus();
  } else {
    button.focus();
  }
}

function refreshComposerButton() {
  const button = $('btn-send');
  const composer = $('composer');
  if (!button || !composer) return;
  const hasText = (composer.value || '').trim().length > 0;
  const recording = Boolean(recorder);
  const label = recording ? 'Stop recording' : hasText ? 'Send' : 'Voice message';
  if (button.textContent.trim() !== label) button.textContent = label;
  button.setAttribute('aria-label', label);
  button.type = recording || !hasText ? 'button' : 'submit';
  button.dataset.mode = recording ? 'stop' : hasText ? 'send' : 'record';
}

function setRecordButtonState(recording) {
  const button = $('btn-record');
  button.setAttribute('aria-pressed', recording ? 'true' : 'false');
  button.textContent = recording ? 'Stop recording' : 'Record voice message';
}

function startRecordTimer() {
  const tick = () => {
    if (!recorder || !recorder.startedAt) return;
    $('recorder-time').textContent = formatClock(Date.now() - recorder.startedAt);
  };
  tick();
  recordTimer = setInterval(tick, 500);
}

function stopRecordTimer() {
  if (recordTimer) clearInterval(recordTimer);
  recordTimer = null;
}

async function beginRecording(mode) {
  const forGroup = state.recordTarget === 'group';
  if (forGroup ? !state.currentGroup : !state.currentPeer) {
    announce(forGroup ? 'Open a group before recording' : 'Open a chat before recording');
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    const message = 'Not connected right now. A voice message needs the connection.';
    showAlert(message);
    announce(message);
    return;
  }
  if (!media.recordingSupported()) {
    const message = 'This browser cannot record audio. Try Chrome on Android or a desktop browser.';
    showAlert(message);
    announce(message);
    return;
  }
  if (recorder) return;

  clearPendingVoice();
  recorder = new media.VoiceRecorder();
  $('recorder-panel').hidden = false;
  $('rec-audio').hidden = true;
  $('btn-rec-stop').disabled = true;
  $('btn-rec-send').disabled = true;
  $('btn-rec-play').disabled = true;
  setRecordButtonState(true);
  refreshComposerButton();
  refreshGroupComposerButton();

  // A spoken warning before the microphone opens. The pause after it is what
  // keeps the screen reader's voice out of the file: the microphone does not
  // open until the sentence has had time to finish.
  setRecordStatus(
    mode === 'hold'
      ? 'Starting the microphone. Keep holding the button and speak.'
      : 'Starting the microphone in one second. The app will beep, then record.',
  );

  try {
    if (mode !== 'hold') {
      await new Promise((resolve) => setTimeout(resolve, 1400));
    }
    if (!recorder) return;
    await recorder.start({
      onAutoStop: () => {
        setRecordStatus('Recording stopped at the ten minute limit.', { live: true });
        void finishRecording({ auto: true });
      },
    });
  } catch (err) {
    const reason = err && err.name === 'NotAllowedError'
      ? 'Microphone permission was refused. Allow the microphone for this site, then try again.'
      : `The microphone could not be opened: ${(err && err.message) || 'unknown error'}`;
    showAlert(reason);
    announce(reason);
    await cancelRecording();
    return;
  }

  // The button is the one control that matters while recording, so it keeps
  // the focus. Nothing jumps to Cancel: a keyboard user should never be one
  // stray Tab away from throwing the recording away.
  if (document.activeElement !== $('btn-record')) $('btn-record').focus();

  // From here until stop the app stays silent on purpose.
  setRecordStatus('Recording. Nothing is announced until you stop.', { live: false });
  $('recorder-time').textContent = '0:00';
  startRecordTimer();
  $('btn-rec-stop').disabled = false;
  $('btn-rec-cancel').disabled = false;
  $('btn-rec-send').disabled = true;
  $('btn-rec-play').disabled = true;
}

async function finishRecording({ auto = false, sendNow = false } = {}) {
  if (!recorder) return;
  stopRecordTimer();
  const result = await recorder.stop();
  recorder = null;
  setRecordButtonState(false);
  refreshComposerButton();
  refreshGroupComposerButton();
  $('btn-rec-stop').disabled = true;

  if (!result) {
    setRecordStatus('Recording cancelled.', { live: true });
    return;
  }
  if (result.durationMs < 400) {
    setRecordStatus('That was too short to send. Press Record voice message to try again.', { live: true });
    announce('Recording too short to send');
    return;
  }

  pendingVoice = { ...result, url: URL.createObjectURL(result.blob) };
  $('rec-audio').src = pendingVoice.url;
  $('rec-audio').hidden = false;
  $('btn-rec-play').disabled = false;
  $('btn-rec-send').disabled = false;
  $('btn-rec-cancel').disabled = false;

  const sizeText = media.formatBytes(result.blob.size);
  const warning = media.uploadTimeWarning(result.blob.size);
  const summary = `Voice message recorded, ${media.formatDuration(result.durationMs)}, ${sizeText}. On a slow mobile connection it takes ${warning} to send. Press Play preview to listen, Send voice message to send it, or Cancel recording to delete it.${auto ? '' : ''}`;
  setRecordStatus(summary, { live: true });
  announce(summary);
  $('btn-rec-send').focus();
  if (sendNow) await sendPendingVoice();
}

async function cancelRecording() {
  stopRecordTimer();
  if (recorder) {
    await recorder.cancel();
    recorder = null;
  }
  clearPendingVoice();
  setRecordButtonState(false);
  setRecordStatus('Recording cancelled. Nothing was sent.', { live: true });
  announce('Recording cancelled. Nothing was sent.');
  $('btn-record').focus();
}

function clearPendingVoice() {
  if (pendingVoice && pendingVoice.url) URL.revokeObjectURL(pendingVoice.url);
  pendingVoice = null;
  const audio = $('rec-audio');
  if (audio) {
    audio.pause();
    audio.removeAttribute('src');
    audio.hidden = true;
  }
  const panel = $('recorder-panel');
  if (panel) panel.hidden = true;
  const time = $('recorder-time');
  if (time) time.textContent = '';
  const stop = $('btn-rec-stop');
  if (stop) stop.disabled = false;
  const send = $('btn-rec-send');
  if (send) send.disabled = false;
  const play = $('btn-rec-play');
  if (play) {
    play.disabled = false;
    play.textContent = 'Play preview';
  }
}

function toggleRecordingByTap() {
  if (!recorder) {
    void beginRecording('tap');
    return;
  }
  if (recorder.isRecording) {
    void finishRecording();
    return;
  }
  // Pressed again while the microphone is still opening: treat it as a cancel
  // rather than leaving the button in a state that does nothing.
  void cancelRecording();
}

// ----------------------------------------------------------------- camera ---

function setCameraStatus(text) {
  const element = $('camera-status');
  if (element) element.textContent = text;
}

async function openCameraPanel() {
  if (!state.currentPeer) {
    announce('Open a chat before taking a photo');
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    const message = 'Not connected right now. A photo needs the connection.';
    showAlert(message);
    announce(message);
    return;
  }
  if (!cameraSupported()) {
    const message = 'This browser cannot open the camera here. Use Chrome on Android, or attach a photo instead.';
    showAlert(message);
    announce(message);
    return;
  }

  clearPendingPhoto();
  $('camera-panel').hidden = false;
  setCameraStatus('Opening the camera.');
  try {
    await camera.open($('camera-preview'));
  } catch (err) {
    const reason = err && err.name === 'NotAllowedError'
      ? 'Camera permission was refused. Allow the camera for this site, then try again.'
      : `The camera could not be opened: ${(err && err.message) || 'unknown error'}. You can attach a photo instead.`;
    showAlert(reason);
    announce(reason);
    $('camera-panel').hidden = true;
    return;
  }

  updateCameraSwitchLabel();
  const label = camera.facingLabel();
  setCameraStatus(`Camera open, ${label}. Press Take a photo when the picture is framed.`);
  announce(`Camera open, ${label}. Press Take a photo when the picture is framed.`);
  $('btn-camera-shot').focus();
}

function updateCameraSwitchLabel() {
  const button = $('btn-camera-switch');
  if (!button) return;
  button.textContent = camera.facingMode === 'environment'
    ? 'Switch to the front camera'
    : 'Switch to the back camera';
}

async function switchCamera() {
  if (!camera.isOpen) return;
  setCameraStatus('Switching the camera.');
  try {
    const next = await camera.flip();
    updateCameraSwitchLabel();
    const message = next === 'environment' ? 'Back camera.' : 'Front camera.';
    setCameraStatus(message);
    announce(message);
  } catch (err) {
    const message = `The other camera could not be opened: ${(err && err.message) || 'unknown error'}. Staying on the ${camera.facingLabel()}.`;
    setCameraStatus(message);
    announce(message);
  }
}

async function takePhoto() {
  if (!camera.isOpen) return;
  $('btn-camera-shot').disabled = true;
  setCameraStatus('Taking the photo.');
  try {
    const { blob, width, height } = await camera.takePhoto();
    camera.close();
    $('camera-panel').hidden = true;
    clearPendingPhoto();
    pendingPhoto = { blob, url: URL.createObjectURL(blob), width, height };
    $('photo-preview').src = pendingPhoto.url;
    $('photo-panel').hidden = false;
    const warning = `Photo taken, ${media.formatBytes(blob.size)}, ${width} by ${height}. On a slow mobile connection it takes ${media.uploadTimeWarning(blob.size)} to send. Press Send photo to send it, or Take another photo to try again.`;
    $('photo-status').textContent = warning;
    announce('Photo taken, ready to send. ' + warning);
    $('btn-photo-send').focus();
  } catch (err) {
    const message = `The photo could not be taken: ${(err && err.message) || 'unknown error'}. Try again.`;
    setCameraStatus(message);
    announce(message);
  } finally {
    $('btn-camera-shot').disabled = false;
  }
}

function clearPendingPhoto() {
  if (pendingPhoto && pendingPhoto.url) URL.revokeObjectURL(pendingPhoto.url);
  pendingPhoto = null;
  const preview = $('photo-preview');
  if (preview) preview.removeAttribute('src');
  const panel = $('photo-panel');
  if (panel) panel.hidden = true;
}

function closeCamera() {
  camera.close();
  $('camera-panel').hidden = true;
  setCameraStatus('');
  announce('Camera closed.');
  $('btn-video').focus();
}

function cancelPhoto() {
  clearPendingPhoto();
  announce('Photo cancelled. Nothing was sent.');
  $('btn-video').focus();
}

async function sendPendingPhoto() {
  if (!pendingPhoto) {
    announce('Take a photo first');
    return;
  }
  if (state.mediaTarget === 'group' && state.currentGroup) {
    $('btn-photo-send').disabled = true;
    $('photo-status').textContent = 'Sending the photo to the group.';
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      await sendGroupBlob({
        kind: 'file',
        blob: pendingPhoto.blob,
        mimeType: 'image/jpeg',
        name: `photo-${stamp}.jpg`,
      });
      clearPendingPhoto();
      announce('Photo sent to the group.');
    } catch (err) {
      $('photo-status').textContent = 'The photo was not sent to the group.';
      announce('The photo was not sent to the group.');
    } finally {
      $('btn-photo-send').disabled = false;
      state.mediaTarget = 'peer';
    }
    return;
  }
  $('btn-photo-send').disabled = true;
  $('photo-status').textContent = 'Sending the photo.';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const ok = await uploadAndSend({
    kind: 'file',
    blob: pendingPhoto.blob,
    mimeType: 'image/jpeg',
    name: `photo-${stamp}.jpg`,
  });
  $('btn-photo-send').disabled = false;
  if (ok) {
    clearPendingPhoto();
    $('composer').focus();
  } else {
    $('photo-status').textContent = 'The photo was not sent. Press Send photo to try again.';
  }
}

// ------------------------------------------------------------ notifications ---

const PUSH_STORAGE_KEY = 'pchat.push';

function pushSupported() {
  return (
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator &&
    typeof Notification !== 'undefined' &&
    Boolean(cfg.vapidKey)
  );
}

function storedPush() {
  try {
    return JSON.parse(localStorage.getItem(PUSH_STORAGE_KEY) || 'null');
  } catch {
    return null;
  }
}

function savePushState(value) {
  try {
    if (value) localStorage.setItem(PUSH_STORAGE_KEY, JSON.stringify(value));
    else localStorage.removeItem(PUSH_STORAGE_KEY);
  } catch {
    /* private mode: notifications simply will not stay on */
  }
}

/** Draws the switch from what is actually true, not from what was clicked. */
function refreshNotificationsSwitch() {
  const button = $('btn-notifications');
  const status = $('notifications-status');
  if (!button) return;
  if (!pushSupported()) {
    button.hidden = true;
    if (status) status.textContent = 'This browser cannot show notifications for the app.';
    return;
  }
  button.hidden = false;
  const stored = storedPush();
  const on = Boolean(stored && stored.token) && Notification.permission === 'granted';
  button.setAttribute('aria-checked', on ? 'true' : 'false');
  button.textContent = on ? 'Notifications are on. Turn them off' : 'Notifications are off. Turn them on';
  if (status && !status.textContent) {
    status.textContent = on
      ? 'This device gets a notification when a message is waiting.'
      : 'Turn this on to hear about messages while the app is closed.';
  }
}

async function enableNotifications() {
  const status = $('notifications-status');
  const say = (text) => {
    if (status) status.textContent = text;
    announce(text);
  };
  if (!pushSupported()) {
    say('This browser cannot show notifications for the app.');
    return;
  }
  say('Asking this browser for permission.');
  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      say('Notifications stay off. You can turn them on later from this same switch.');
      refreshNotificationsSwitch();
      return;
    }
    const registration = await navigator.serviceWorker.register('firebase-messaging-sw.js', {
      scope: './',
    });
    const { getToken } = await import('https://www.gstatic.com/firebasejs/11.0.2/firebase-messaging.js');
    const { messaging } = await loadFirebaseMessaging();
    const token = await getToken(messaging, {
      vapidKey: cfg.vapidKey,
      serviceWorkerRegistration: registration,
    });
    if (!token) {
      say('The notification token could not be made. Nothing was changed.');
      refreshNotificationsSwitch();
      return;
    }
    await api.registerPush(token);
    savePushState({ token });
    say('Notifications are on. This device will hear about messages while the app is closed.');
    refreshNotificationsSwitch();
  } catch (err) {
    say(`Notifications could not be turned on: ${(err && err.message) || 'unknown error'}.`);
    refreshNotificationsSwitch();
  }
}

async function disableNotifications() {
  const status = $('notifications-status');
  const say = (text) => {
    if (status) status.textContent = text;
    announce(text);
  };
  const stored = storedPush();
  try {
    if (stored && stored.token) await api.unregisterPush(stored.token);
  } catch {
    /* the server copy is harmless; the local switch still goes off */
  }
  try {
    const { deleteToken } = await import('https://www.gstatic.com/firebasejs/11.0.2/firebase-messaging.js');
    const { messaging } = await loadFirebaseMessaging();
    await deleteToken(messaging);
  } catch {
    /* nothing to delete */
  }
  savePushState(null);
  say('Notifications are off for this device.');
  refreshNotificationsSwitch();
}

function toggleNotifications() {
  const stored = storedPush();
  const on = Boolean(stored && stored.token) && Notification.permission === 'granted';
  if (on) void disableNotifications();
  else void enableNotifications();
}

// ------------------------------------------------------------------ polls ---

/**
 * A poll is an ordinary encrypted message that happens to be JSON:
 *   { k: 'poll', id, q, opts: [...], multi: false }
 * and a vote is another one:
 *   { k: 'vote', pollId, choice }
 * The server sees ciphertext for both and never learns the question, the
 * options or who voted for what.
 */

function parsePollPayload(text) {
  if (typeof text !== 'string' || text[0] !== '{') return null;
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.k === 'poll' && parsed.id && Array.isArray(parsed.opts)) return { kind: 'poll', poll: parsed };
    if (parsed.k === 'vote' && parsed.pollId && Number.isInteger(parsed.choice)) {
      return { kind: 'vote', vote: parsed };
    }
  } catch {
    /* an ordinary message that starts with a brace */
  }
  return null;
}

/** Every vote in this chat, counted by poll. */
function tallyVotes(peerId) {
  const messages = state.messages.get(peerId) || [];
  const votes = new Map();
  const me = state.session.accountId;
  for (const message of messages) {
    const parsed = parsePollPayload(message.text);
    if (!parsed || parsed.kind !== 'vote') continue;
    const voter = message.senderAccountId || (message.direction === 'out' ? me : peerId);
    const poll = votes.get(parsed.vote.pollId) || new Map();
    poll.set(voter, parsed.vote.choice);
    votes.set(parsed.vote.pollId, poll);
  }
  return votes;
}

function renderPollBubble(poll, message, peerId) {
  const holder = document.createElement('div');
  holder.className = 'poll';
  const question = document.createElement('p');
  question.className = 'poll-question';
  question.textContent = poll.q;
  holder.append(question);

  const votes = tallyVotes(peerId).get(poll.id) || new Map();
  const counts = poll.opts.map(() => 0);
  for (const choice of votes.values()) {
    if (counts[choice] !== undefined) counts[choice] += 1;
  }
  const myChoice = votes.get(state.session.accountId);
  const total = votes.size;

  const list = document.createElement('ul');
  list.className = 'poll-options';
  poll.opts.forEach((option, index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const count = counts[index];
    const chosen = myChoice === index;
    button.textContent = `${option}: ${count} ${count === 1 ? 'vote' : 'votes'}${chosen ? ', your choice' : ''}`;
    button.setAttribute('aria-pressed', chosen ? 'true' : 'false');
    button.addEventListener('click', () => void voteInPoll(poll.id, index));
    item.append(button);
    list.append(item);
  });
  holder.append(list);

  const summary = document.createElement('p');
  summary.className = 'poll-summary';
  // Counts are what this device has seen. Until the other side's votes have
  // arrived, that is not the whole picture, and it says so.
  summary.textContent = `${total} ${total === 1 ? 'vote' : 'votes'} on this device`;
  holder.append(summary);
  return holder;
}

async function voteInPoll(pollId, choice) {
  const peerId = state.currentPeer;
  if (!peerId) return;
  if (!messenger || messenger.state !== 'online') {
    announce('Not connected right now. Your vote was not sent.');
    return;
  }
  try {
    const message = await messenger.sendText(
      peerId,
      JSON.stringify({ k: 'vote', pollId, choice }),
    );
    addMessageToChat(peerId, message);
    renderChat();
    announce('Vote sent.');
  } catch (err) {
    announce(`Your vote was not sent: ${(err && err.message) || 'unknown error'}.`);
  }
}

function openPollForm() {
  const panel = $('poll-panel');
  if (!panel) return;
  const forGroup = state.pollTarget === 'group' && state.currentGroup;
  if (!forGroup && !state.currentPeer) {
    announce('Open a chat before making a poll');
    return;
  }
  panel.hidden = false;
  $('poll-status').textContent = '';
  for (const id of ['poll-question', 'poll-option-1', 'poll-option-2', 'poll-option-3', 'poll-option-4', 'poll-option-5', 'poll-option-6']) {
    $(id).value = '';
  }
  announce('New poll. Type the question, then at least two options.');
  $('poll-question').focus();
}

function closePollForm({ focusBack = true } = {}) {
  const panel = $('poll-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  state.pollTarget = 'peer';
  if (focusBack) {
    $('btn-attach').focus();
    announce('Poll form closed.');
  }
}

async function sendPoll() {
  const peerId = state.currentPeer;
  const status = $('poll-status');
  const forGroup = state.pollTarget === 'group' && state.currentGroup;
  if (!forGroup && !peerId) return;
  const question = ($('poll-question').value || '').trim();
  const options = [];
  for (let i = 1; i <= 6; i += 1) {
    const value = ($(`poll-option-${i}`).value || '').trim();
    if (value) options.push(value);
  }
  if (question.length < 2) {
    if (status) status.textContent = 'A poll needs a question.';
    announce('A poll needs a question.');
    $('poll-question').focus();
    return;
  }
  if (options.length < 2) {
    if (status) status.textContent = 'A poll needs at least two options.';
    announce('A poll needs at least two options.');
    $('poll-option-2').focus();
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    if (status) status.textContent = 'Not connected right now. The poll was not sent.';
    return;
  }
  $('btn-poll-send').disabled = true;
  if (state.pollTarget === 'group' && state.currentGroup) {
    try {
      await sendGroupPoll(question, options);
      closePollForm({ focusBack: false });
      announce('Poll sent to the group.');
    } catch (err) {
      const text = `The poll was not sent: ${(err && err.message) || 'unknown error'}.`;
      if (status) status.textContent = text;
      announce(text);
    } finally {
      $('btn-poll-send').disabled = false;
    }
    return;
  }
  try {
    const id = crypto.randomId();
    const message = await messenger.sendText(
      peerId,
      JSON.stringify({ k: 'poll', id, q: question, opts: options, multi: false }),
    );
    addMessageToChat(peerId, message);
    renderChat();
    closePollForm({ focusBack: false });
    announce('Poll sent.');
  } catch (err) {
    const text = `The poll was not sent: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  } finally {
    $('btn-poll-send').disabled = false;
  }
}

// ----------------------------------------------------------------- groups ---

const GROUP_STORE_PREFIX = 'pchat.groups.';

function loadLocalGroups() {
  if (!state.session) return {};
  try {
    const stored = JSON.parse(
      localStorage.getItem(GROUP_STORE_PREFIX + state.session.accountId) || '{}',
    );
    let upgraded = false;
    for (const entry of Object.values(stored)) {
      if (entry && !entry.keyring && entry.key) {
        entry.keyring = groups.normalizeKeyring({ key: entry.key });
        delete entry.key;
        upgraded = true;
      }
    }
    if (upgraded) saveLocalGroups(stored);
    return stored;
  } catch {
    return {};
  }
}

function saveLocalGroups(map) {
  if (!state.session) return;
  try {
    localStorage.setItem(GROUP_STORE_PREFIX + state.session.accountId, JSON.stringify(map));
  } catch {
    /* storage full: the server still has the group, only the key would be lost */
  }
}

/** Every group this device knows a key for. */
function knownGroups() {
  return loadLocalGroups();
}

function setGroupsStatus(text) {
  const node = $('groups-status');
  if (node) node.textContent = text;
}

function renderGroupList() {
  const list = $('group-list');
  const empty = $('groups-empty');
  if (!list) return;
  const known = knownGroups();
  const entries = Object.entries(known).sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  list.textContent = '';
  if (empty) empty.hidden = entries.length > 0;

  for (const [groupId, group] of entries) {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const count = (group.members || []).length;
    button.textContent = `${group.name || 'Group'}, ${count} ${count === 1 ? 'member' : 'members'}`;
    button.setAttribute('aria-label', `Open group ${group.name || 'group'}, ${count} members`);
    button.addEventListener('click', () => void openGroupScreen(groupId));
    item.append(button);
    list.append(item);
  }
}

function renderMembersPicker() {
  const list = $('group-members-picker');
  if (!list) return;
  list.textContent = '';
  const me = state.session && state.session.accountId;
  for (const entry of state.peers.values()) {
    if (!entry || entry.accountId === me) continue;
    const item = document.createElement('li');
    item.className = 'notice';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = entry.displayName || 'Someone';
    button.dataset.accountId = entry.accountId;
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      const pressed = button.getAttribute('aria-pressed') === 'true';
      button.setAttribute('aria-pressed', pressed ? 'false' : 'true');
      announce(`${button.textContent} ${pressed ? 'removed from' : 'added to'} the group.`);
    });
    item.append(button);
    list.append(item);
  }
}

function openGroupCreate() {
  const panel = $('group-create-panel');
  if (!panel) return;
  panel.hidden = false;
  $('btn-group-create').setAttribute('aria-expanded', 'true');
  $('group-name').value = '';
  $('group-create-status').textContent = '';
  const privateChoice = document.querySelector('input[name="group-visibility"][value="private"]');
  if (privateChoice) privateChoice.checked = true;
  renderMembersPicker();
  announce('Create a group. Type a name, then press the people who should be in it.');
  $('group-name').focus();
  // The list of people can be a few minutes old; ask the server for a fresh one.
  void refreshDirectory().then(() => renderMembersPicker());
}

function closeGroupCreate({ focusButton = true } = {}) {
  const panel = $('group-create-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('btn-group-create').setAttribute('aria-expanded', 'false');
  if (focusButton) {
    $('btn-group-create').focus();
    announce('Group form closed.');
  }
}

async function submitGroupCreate(event) {
  event.preventDefault();
  const name = $('group-name').value.trim();
  const status = $('group-create-status');
  if (name.length < 2) {
    if (status) status.textContent = 'A group needs a name.';
    announce('A group needs a name.');
    $('group-name').focus();
    return;
  }
  const members = Array.from(
    document.querySelectorAll('#group-members-picker button[aria-pressed="true"]'),
  )
    .map((button) => button.dataset.accountId)
    .filter(Boolean);

  $('btn-group-create-submit').disabled = true;
  if (status) status.textContent = 'Creating the group.';
  try {
    const picked = document.querySelector('input[name="group-visibility"]:checked');
    const visibility = picked && picked.value === 'public' ? 'public' : 'private';
    const created = await api.createGroup({ name, members, visibility });
    const group = created.group;
    const keyring = groups.createKeyring();
    const known = knownGroups();
    known[group.id] = {
      name: group.name,
      members: group.members,
      createdBy: group.createdBy,
      keyring,
      updatedAt: Date.now(),
    };
    saveLocalGroups(known);

    // The key goes to every member inside an ordinary sealed envelope, so the
    // server never sees it.
    for (const memberId of group.members) {
      if (memberId === state.session.accountId) continue;
      try {
        await messenger.sendText(
          memberId,
          groups.keyControl({
            groupId: group.id,
            name: group.name,
            members: group.members,
            createdBy: group.createdBy,
            keyring,
          }),
        );
      } catch (err) {
        announce(`The group was made, but ${peerName(memberId)} could not be sent the key yet.`);
      }
    }

    renderGroupList();
    closeGroupCreate({ focusButton: false });
    if (status) status.textContent = 'Group created.';
    announce(`Group ${group.name} created with ${group.members.length} members.`);
    showView('groups');
    $('groups-title')?.focus();
  } catch (err) {
    const text = `The group could not be created: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  } finally {
    $('btn-group-create-submit').disabled = false;
  }
}

/** A group key arrived from another member: keep it and take the group in. */
function handleGroupControl(peerId, text) {
  if (!groups.isGroupControl(text)) return false;
  const payload = groups.decodeControl(text);
  if (!payload) return true;
  if (payload.kind === 'group-msg') {
    void receiveGroupMessage(peerId, payload);
    return true;
  }
  if (payload.kind === 'history-req') {
    void answerHistoryRequest(peerId, payload);
    return true;
  }
  if (payload.kind === 'history-res') {
    void receiveHistoryBatch(peerId, payload);
    return true;
  }
  if (payload.kind === 'group-deleted') {
    handleGroupDeleted(payload);
    return true;
  }
  const incoming = groups.normalizeKeyring(payload);
  if (payload.kind !== 'group-key' || !payload.groupId || !incoming) return true;
  const known = knownGroups();
  const existing = known[payload.groupId];
  known[payload.groupId] = {
    name: payload.name || (existing && existing.name) || 'Group',
    members: payload.members || (existing && existing.members) || [peerId],
    createdBy: payload.createdBy || (existing && existing.createdBy) || null,
    keyring: groups.mergeKeyrings(existing && existing.keyring, incoming),
    updatedAt: Date.now(),
  };
  saveLocalGroups(known);
  renderGroupList();
  announce(`You were added to the group ${known[payload.groupId].name}.`);
  // The person who added us holds the history; ask them for it.
  if (groupRawEntries(payload.groupId).length === 0) {
    void requestGroupHistory(payload.groupId, peerId);
  }
  if (state.view === 'group' && state.currentGroup === payload.groupId) {
    void loadGroupHistory(payload.groupId);
  }
  return true;
}

/**
 * A new epoch for a group: everyone still in it gets the new keyring, the people
 * we are closing out do not. Old messages stay readable, because the keyring
 * keeps every earlier epoch.
 */
async function rotateGroupKey(groupId, { exclude = [] } = {}) {
  const known = knownGroups();
  const group = known[groupId];
  if (!group) return null;
  group.keyring = groups.rotateKeyring(group.keyring);
  group.updatedAt = Date.now();
  saveLocalGroups(known);
  const skip = new Set([state.session.accountId, ...exclude]);
  for (const memberId of group.members || []) {
    if (skip.has(memberId)) continue;
    try {
      await messenger.sendText(
        memberId,
        groups.keyControl({
          groupId,
          name: group.name,
          members: group.members,
          createdBy: group.createdBy,
          keyring: group.keyring,
        }),
      );
    } catch {
      // The next envelope to that person carries the current keyring anyway.
    }
  }
  return group.keyring;
}

/** The member list, with a Remove button for whoever may remove people. */
function showGroupMembers() {
  const list = $('group-member-list');
  const known = knownGroups();
  const group = known[state.currentGroup];
  if (!list || !group) return;
  list.textContent = '';
  const me = state.session && state.session.accountId;
  const canRemove = group.createdBy === me;
  for (const memberId of group.members || []) {
    const item = document.createElement('li');
    item.className = 'notice';
    const name = memberId === me ? 'You' : peerName(memberId);
    const label = document.createElement('p');
    label.className = 'notice-body';
    label.textContent = name;
    item.append(label);
    if (canRemove && memberId !== me && memberId !== group.createdBy) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `Remove ${name}`;
      button.setAttribute('aria-label', `Remove ${name} from this group`);
      button.addEventListener('click', () => removeGroupMember(memberId));
      item.append(button);
    }
    list.append(item);
  }
  list.hidden = false;
  const count = (group.members || []).length;
  announce(
    `${count} ${count === 1 ? 'member' : 'members'}.${
      canRemove ? ' Each person can be removed.' : ''
    }`,
  );
}

function removeGroupMember(memberId) {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  if (!group) return;
  const name = peerName(memberId);
  askConfirm({
    title: `Remove ${name}?`,
    text: `${name} will stop getting this group's messages, and a new key is made so nothing said afterwards can be read by them. What they already had stays on their device.`,
    yesLabel: `Remove ${name}`,
    onYes: async () => {
      try {
        const result = await api.updateGroup(groupId, { removeMember: memberId });
        const members = (result && result.group && result.group.members) || group.members;
        group.members = members;
        group.updatedAt = Date.now();
        saveLocalGroups(known);
        closeConfirm({ focusBack: false });
        await rotateGroupKey(groupId, { exclude: [memberId] });
        showGroupMembers();
        renderGroupList();
        announce(`${name} was removed, and the group key was changed.`);
      } catch (err) {
        closeConfirm({ focusBack: false });
        announce(`That person could not be removed: ${(err && err.message) || 'unknown error'}.`);
      }
    },
  });
}

function openGroupAddPeople() {
  const panel = $('group-add-panel');
  const known = knownGroups();
  const group = known[state.currentGroup];
  if (!panel || !group) return;
  panel.hidden = false;
  $('btn-group-add-people').setAttribute('aria-expanded', 'true');
  $('group-add-status').textContent = '';
  renderAddPicker();
  announce('Add people. Pick everyone who should join, then press Add these people.');
  const first = document.querySelector('#group-add-picker button');
  (first || $('btn-group-add-close')).focus();
  void refreshDirectory().then(() => renderAddPicker());
}

function closeGroupAddPeople({ focusButton = true } = {}) {
  const panel = $('group-add-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('btn-group-add-people').setAttribute('aria-expanded', 'false');
  if (focusButton) {
    $('btn-group-add-people').focus();
    announce('Add people closed.');
  }
}

function renderAddPicker() {
  const list = $('group-add-picker');
  const known = knownGroups();
  const group = known[state.currentGroup];
  if (!list || !group) return;
  const me = state.session && state.session.accountId;
  const members = new Set(group.members || []);
  const chosen = new Set(
    Array.from(list.querySelectorAll('button[aria-pressed="true"]')).map(
      (button) => button.dataset.accountId,
    ),
  );
  list.textContent = '';
  const candidates = Array.from(state.peers.values()).filter(
    (entry) => entry && entry.accountId !== me && !members.has(entry.accountId),
  );
  if (candidates.length === 0) {
    const item = document.createElement('li');
    item.className = 'notice';
    item.textContent = 'Everyone this device knows is already in the group.';
    list.append(item);
    return;
  }
  for (const entry of candidates) {
    const item = document.createElement('li');
    item.className = 'notice';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = entry.displayName || 'Someone';
    button.dataset.accountId = entry.accountId;
    button.setAttribute('aria-pressed', chosen.has(entry.accountId) ? 'true' : 'false');
    button.addEventListener('click', () => {
      const pressed = button.getAttribute('aria-pressed') === 'true';
      button.setAttribute('aria-pressed', pressed ? 'false' : 'true');
      announce(`${button.textContent} ${pressed ? 'not added' : 'will be added'}.`);
    });
    item.append(button);
    list.append(item);
  }
}

async function submitAddPeople() {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  const status = $('group-add-status');
  if (!group) return;
  const picked = Array.from(
    document.querySelectorAll('#group-add-picker button[aria-pressed="true"]'),
  )
    .map((button) => button.dataset.accountId)
    .filter(Boolean);
  if (picked.length === 0) {
    if (status) status.textContent = 'Pick at least one person first.';
    announce('Pick at least one person first.');
    return;
  }
  $('btn-group-add-submit').disabled = true;
  if (status) status.textContent = 'Adding.';
  try {
    const result = await api.updateGroup(groupId, { addMembers: picked });
    const members = (result && result.group && result.group.members) || [
      ...(group.members || []),
      ...picked,
    ];
    group.members = members;
    group.updatedAt = Date.now();
    saveLocalGroups(known);
    // The whole keyring goes over, which is what lets them read the history.
    for (const memberId of picked) {
      try {
        await messenger.sendText(
          memberId,
          groups.keyControl({
            groupId,
            name: group.name,
            members,
            keyring: group.keyring,
          }),
        );
      } catch {
        if (status) status.textContent = `${peerName(memberId)} could not be sent the key yet.`;
        announce(`${peerName(memberId)} could not be sent the key yet. Try adding them again.`);
      }
    }
    closeGroupAddPeople({ focusButton: false });
    renderGroupList();
    showGroupMembers();
    const names = picked.map((id) => peerName(id)).join(', ');
    announce(`${names} ${picked.length === 1 ? 'was' : 'were'} added and can read the history.`);
  } catch (err) {
    const text = `They could not be added: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  } finally {
    $('btn-group-add-submit').disabled = false;
  }
}

function openGroupRename() {
  const panel = $('group-rename-panel');
  const known = knownGroups();
  const group = known[state.currentGroup];
  if (!panel || !group) return;
  panel.hidden = false;
  $('group-rename-name').value = group.name || '';
  $('group-rename-status').textContent = '';
  $('btn-group-rename').setAttribute('aria-expanded', 'true');
  announce('Rename this group. Type the new name, then press Save the name.');
  $('group-rename-name').focus();
  $('group-rename-name').select();
}

function closeGroupRename({ focusButton = true } = {}) {
  const panel = $('group-rename-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('btn-group-rename').setAttribute('aria-expanded', 'false');
  if (focusButton) {
    $('btn-group-rename').focus();
    announce('Rename closed.');
  }
}

async function saveGroupRename() {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  const name = ($('group-rename-name').value || '').trim();
  const status = $('group-rename-status');
  if (!group) return;
  if (name.length < 2) {
    if (status) status.textContent = 'A group needs a name of at least two letters.';
    announce('A group needs a name of at least two letters.');
    $('group-rename-name').focus();
    return;
  }
  $('btn-group-rename-save').disabled = true;
  if (status) status.textContent = 'Saving the name.';
  try {
    const result = await api.updateGroup(groupId, { name });
    const saved = (result && result.group && result.group.name) || name;
    group.name = saved;
    group.updatedAt = Date.now();
    saveLocalGroups(known);
    // The others learn the new name the same way they got the key: a sealed
    // control message, so the name never depends on the server's copy alone.
    for (const memberId of group.members || []) {
      if (memberId === state.session.accountId) continue;
      try {
        await messenger.sendText(
          memberId,
          groups.keyControl({
            groupId,
            name: saved,
            members: group.members,
            createdBy: group.createdBy,
            keyring: group.keyring,
          }),
        );
      } catch {
        /* the next envelope to that person carries the current name */
      }
    }
    $('group-title').textContent = saved;
    renderGroupList();
    closeGroupRename({ focusButton: false });
    announce(`The group is now called ${saved}.`);
    $('group-title')?.focus();
  } catch (err) {
    const text = `The name was not changed: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  } finally {
    $('btn-group-rename-save').disabled = false;
  }
}

function reportCurrentGroup() {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  if (!group) return;
  const target = group.createdBy;
  if (!target || target === state.session.accountId) {
    // A report needs someone to report; the person who made the group cannot
    // report themselves, so the button is not shown for them at all.
    announce('You made this group, so there is nobody to report here.');
    return;
  }
  askConfirm({
    title: `Report ${group.name}?`,
    text: 'This sends a report to the app admin. Nobody in the group is told about it.',
    yesLabel: 'Send the report',
    onYes: async () => {
      try {
        await api.createReport({
          targetAccountId: target,
          scope: 'chat',
          groupId,
          context: group.name || 'Group',
        });
        closeConfirm({ focusBack: false });
        const text = 'Report sent. The admin will see it on the Home tab.';
        announce(text);
        setGroupsStatus(text);
        const menuStatus = $('group-menu-status');
        if (menuStatus) menuStatus.textContent = text;
      } catch (err) {
        closeConfirm({ focusBack: false });
        announce(`The report was not sent: ${(err && err.message) || 'unknown error'}.`);
      }
    },
  });
}

/** Saves a file from a group message, decrypting it on this device. */
async function downloadGroupMedia(info, button) {
  const group = knownGroups()[state.currentGroup];
  if (!group) return;
  button.disabled = true;
  announce('Downloading the file.');
  try {
    const ciphertext = await media.downloadMedia({
      serverUrl: cfg.serverUrl || '',
      token: api.token,
      mediaId: info.id,
    });
    const blob = await media.openBlob(ciphertext, info.key, info.iv, info.mime);
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = info.name || 'file';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    announce(`Saved ${info.name || 'the file'}.`);
  } catch (err) {
    announce(`The file could not be downloaded: ${(err && err.message) || 'unknown error'}.`);
  } finally {
    button.disabled = false;
  }
}

/** Sends one file to the group: sealed here, then a pointer inside the group. */
/** Seals one blob, uploads it for the group, and points at it in the log. */
async function sendGroupBlob({ kind, blob, mimeType, durationMs, name, size }) {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  if (!group || !blob) return false;
  if (!messenger || messenger.state !== 'online') {
    announce('Not connected right now. A group message needs the connection.');
    return false;
  }
  const sealed = await media.sealBlob(new Uint8Array(await blob.arrayBuffer()));
  const recipients = (group.members || []).filter((id) => id !== state.session.accountId);
  const uploaded = await media.uploadMedia({
    serverUrl: cfg.serverUrl || '',
    token: api.token,
    kind,
    recipients,
    ciphertext: sealed.ciphertext,
  });
  const descriptor = {
    k: 'media',
    kind,
    id: uploaded.mediaId,
    key: sealed.mediaKey,
    iv: sealed.mediaIv,
    name: name || 'file',
    mime: mimeType || 'application/octet-stream',
    size: size || blob.size,
  };
  if (durationMs) descriptor.durationMs = durationMs;
  const envelope = await groups.sealGroupText(group.keyring, JSON.stringify(descriptor));
  await publishGroupEnvelope(groupId, envelope);
  return true;
}

async function sendGroupFile(file) {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  if (!group || !file) return;
  const limit = media.MEDIA_LIMITS.file;
  if (file.size > limit) {
    const text = `That file is ${media.formatBytes(file.size)}. A group file can be at most ${media.formatBytes(limit)}.`;
    announce(text);
    setGroupsStatus(text);
    return;
  }
  const warning = media.uploadTimeWarning(file.size);
  if (warning) announce(warning);
  if (!messenger || messenger.state !== 'online') {
    announce('Not connected right now. A group file needs the connection.');
    return;
  }
  $('btn-group-attach').disabled = true;
  announce(`Sending ${file.name}, ${media.formatBytes(file.size)}.`);
  try {
    const sent = await sendGroupBlob({
      kind: 'file',
      blob: file,
      mimeType: file.type || 'application/octet-stream',
      name: file.name,
      size: file.size,
    });
    if (sent) announce(`${file.name} was sent to the group.`);
  } catch (err) {
    announce(`The file was not sent: ${(err && err.message) || 'unknown error'}.`);
  } finally {
    $('btn-group-attach').disabled = false;
    const input = $('group-file');
    if (input) input.value = '';
  }
}

/** The group's one button: Send when there is text, Voice when there is not. */
function refreshGroupComposerButton() {
  const button = $('btn-group-send');
  const composer = $('group-composer');
  if (!button || !composer) return;
  const hasText = (composer.value || '').trim().length > 0;
  const recording = Boolean(recorder) && state.recordTarget === 'group';
  const label = recording ? 'Stop recording' : hasText ? 'Send' : 'Voice message';
  if (button.textContent.trim() !== label) button.textContent = label;
  button.setAttribute(
    'aria-label',
    recording ? 'Stop recording' : hasText ? 'Send to the group' : 'Record a voice message for the group',
  );
  button.type = recording || !hasText ? 'button' : 'submit';
}

function setGroupAttachMenuOpen(open) {
  const menu = $('group-attach-menu');
  const button = $('btn-group-attach');
  if (!menu || !button) return;
  menu.hidden = !open;
  button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    announce('What would you like to attach to the group?');
    $('btn-group-gallery').focus();
  } else {
    button.focus();
  }
}

/** Poll inside a group: encrypted with the group key, counted on this device. */
function groupTallyVotes(groupId) {
  const messages = state.groupMessages.get(groupId) || [];
  const votes = new Map();
  const me = state.session.accountId;
  for (const message of messages) {
    const parsed = parsePollPayload(message.text);
    if (!parsed || parsed.kind !== 'vote') continue;
    const voter = message.senderAccountId || me;
    const poll = votes.get(parsed.vote.pollId) || new Map();
    poll.set(voter, parsed.vote.choice);
    votes.set(parsed.vote.pollId, poll);
  }
  return votes;
}

function renderGroupPoll(poll) {
  const holder = document.createElement('div');
  holder.className = 'poll';
  const question = document.createElement('p');
  question.className = 'poll-question';
  question.textContent = poll.q;
  holder.append(question);

  const votes = groupTallyVotes(state.currentGroup).get(poll.id) || new Map();
  const counts = poll.opts.map(() => 0);
  for (const choice of votes.values()) if (counts[choice] !== undefined) counts[choice] += 1;
  const myChoice = votes.get(state.session.accountId);

  const list = document.createElement('ul');
  list.className = 'poll-options';
  poll.opts.forEach((option, index) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    const count = counts[index];
    const chosen = myChoice === index;
    button.textContent = `${option}: ${count} ${count === 1 ? 'vote' : 'votes'}${chosen ? ', your choice' : ''}`;
    button.setAttribute('aria-pressed', chosen ? 'true' : 'false');
    button.addEventListener('click', () => void voteInGroupPoll(poll.id, index));
    item.append(button);
    list.append(item);
  });
  holder.append(list);

  const summary = document.createElement('p');
  summary.className = 'poll-summary';
  summary.textContent = `${votes.size} ${votes.size === 1 ? 'vote' : 'votes'} on this device`;
  holder.append(summary);
  return holder;
}

async function voteInGroupPoll(pollId, choice) {
  const groupId = state.currentGroup;
  const group = knownGroups()[groupId];
  if (!group) return;
  if (!messenger || messenger.state !== 'online') {
    announce('Not connected right now. Your vote was not sent.');
    return;
  }
  try {
    const envelope = await groups.sealGroupText(
      group.keyring,
      JSON.stringify({ k: 'vote', pollId, choice }),
    );
    await publishGroupEnvelope(groupId, envelope);
    announce('Vote sent to the group.');
  } catch (err) {
    announce(`Your vote was not sent: ${(err && err.message) || 'unknown error'}.`);
  }
}

async function sendGroupPoll(question, options) {
  const groupId = state.currentGroup;
  const group = knownGroups()[groupId];
  if (!group) return false;
  const id = crypto.randomId();
  const envelope = await groups.sealGroupText(
    group.keyring,
    JSON.stringify({ k: 'poll', id, q: question, opts: options, multi: false }),
  );
  await publishGroupEnvelope(groupId, envelope);
  return true;
}

/** Plays a voice message from the group, decrypting it here first. */
async function playGroupVoice(info, button) {
  button.disabled = true;
  announce('Opening the voice message.');
  try {
    const ciphertext = await media.downloadMedia({
      serverUrl: cfg.serverUrl || '',
      token: api.token,
      mediaId: info.id,
    });
    const blob = await media.openBlob(ciphertext, info.key, info.iv, info.mime || 'audio/webm');
    const url = URL.createObjectURL(blob);
    const audio = document.createElement('audio');
    audio.src = url;
    audio.hidden = true;
    audio.addEventListener('ended', () => {
      URL.revokeObjectURL(url);
      audio.remove();
      announce('Voice message finished.');
    });
    document.body.append(audio);
    await audio.play();
    announce('Playing the voice message.');
  } catch (err) {
    announce(`The voice message could not be played: ${(err && err.message) || 'unknown error'}.`);
  } finally {
    button.disabled = false;
  }
}

// --------------------------------------------- public groups and invites ---

function setPublicGroupsStatus(text) {
  const node = $('public-groups-status');
  if (node) node.textContent = text;
}

function renderPublicGroups(entries) {
  const list = $('public-group-list');
  const empty = $('public-groups-empty');
  if (!list) return;
  list.textContent = '';
  if (empty) empty.hidden = entries.length > 0;
  for (const entry of entries) {
    const item = document.createElement('li');
    item.className = 'notice';
    const heading = document.createElement('p');
    heading.className = 'notice-title';
    heading.textContent = entry.name;
    const meta = document.createElement('p');
    meta.className = 'note';
    const count = Number(entry.memberCount) || 0;
    meta.textContent = `${count} ${count === 1 ? 'member' : 'members'}.`;
    const button = document.createElement('button');
    button.type = 'button';
    if (entry.isMember) {
      button.textContent = 'Open';
      button.addEventListener('click', () => void openGroupScreen(entry.id));
    } else if (entry.requestPending) {
      button.textContent = 'Request sent';
      button.disabled = true;
    } else {
      button.textContent = 'Ask to join';
      button.addEventListener('click', () => void askToJoin(entry.id, button));
    }
    item.append(heading, meta, button);
    list.append(item);
  }
}

async function loadPublicGroups() {
  if (!state.session) return;
  setPublicGroupsStatus('Loading public groups.');
  try {
    const data = await api.listPublicGroups();
    const groups = data.groups || [];
    renderPublicGroups(groups);
    setPublicGroupsStatus(
      groups.length ? `${groups.length} public ${groups.length === 1 ? 'group' : 'groups'}.` : 'No public groups yet.',
    );
  } catch (err) {
    renderPublicGroups([]);
    setPublicGroupsStatus(`The public groups could not be loaded: ${(err && err.message) || 'unknown error'}.`);
  }
}

async function askToJoin(groupId, button) {
  if (button) button.disabled = true;
  try {
    await api.requestToJoin(groupId);
    if (button) button.textContent = 'Request sent';
    announce('Request sent. A group admin will accept or reject it.');
    setPublicGroupsStatus('Request sent. A group admin will accept or reject it.');
  } catch (err) {
    if (button) button.disabled = false;
    const text = `The request was not sent: ${(err && err.message) || 'unknown error'}.`;
    setPublicGroupsStatus(text);
    announce(text);
  }
}

/** The link a person shares. It opens this app at the join page. */
function inviteLinkFor(code) {
  const base = `${location.origin}${location.pathname}`;
  return `${base}#join/${code}`;
}

let inviteCodeForOpenGroup = '';

async function openGroupInvite() {
  const panel = $('group-invite-panel');
  const groupId = state.currentGroup;
  if (!panel || !groupId) return;
  panel.hidden = false;
  $('btn-group-invite')?.setAttribute('aria-expanded', 'true');
  const status = $('group-invite-status');
  if (status) status.textContent = 'Loading the link.';
  try {
    const data = await api.getGroup(groupId);
    const group = data.group || {};
    inviteCodeForOpenGroup = group.inviteCode || '';
    const link = inviteCodeForOpenGroup ? inviteLinkFor(inviteCodeForOpenGroup) : '';
    const field = $('group-invite-link');
    if (field) field.value = link;
    const what = $('group-invite-what');
    if (what) {
      what.textContent =
        group.visibility === 'public'
          ? 'This is a public group. Anyone with this link can ask to join, and you accept or reject each ask.'
          : 'This is a private group. Anyone with this link is added straight away.';
    }
    if (status) status.textContent = '';
    announce('Invite link open. The link is in the box below.');
    $('group-invite-link')?.focus();
    $('group-invite-link')?.select();
  } catch (err) {
    if (status) status.textContent = `The link could not be made: ${(err && err.message) || 'unknown error'}.`;
  }
}

function closeGroupInvite() {
  const panel = $('group-invite-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('btn-group-invite')?.setAttribute('aria-expanded', 'false');
  $('btn-group-invite')?.focus();
  announce('Invite link closed.');
}

async function copyInviteLink() {
  const field = $('group-invite-link');
  const status = $('group-invite-status');
  const link = field ? field.value : '';
  if (!link) return;
  try {
    await navigator.clipboard.writeText(link);
    if (status) status.textContent = 'The link is copied.';
    announce('The link is copied.');
  } catch {
    // Clipboard access can be refused; the box is selected, so the person can
    // copy it with the keyboard instead.
    field.focus();
    field.select();
    if (status) status.textContent = 'Copy the link from the box: it is selected.';
    announce('Copy the link from the box. It is selected.');
  }
}

async function rotateInviteLink() {
  const groupId = state.currentGroup;
  const status = $('group-invite-status');
  if (!groupId) return;
  try {
    const data = await api.rotateInviteCode(groupId);
    inviteCodeForOpenGroup = (data.group && data.group.inviteCode) || '';
    const field = $('group-invite-link');
    if (field) field.value = inviteLinkFor(inviteCodeForOpenGroup);
    if (status) status.textContent = 'A new link is made. The old link no longer works.';
    announce('A new link is made. The old link no longer works.');
  } catch (err) {
    if (status) status.textContent = `The new link was not made: ${(err && err.message) || 'unknown error'}.`;
  }
}

// ------------------------------------------------------- join requests ---

function renderJoinRequests(requests) {
  const list = $('group-requests-list');
  const empty = $('group-requests-empty');
  if (!list) return;
  list.textContent = '';
  if (empty) empty.hidden = requests.length > 0;
  for (const request of requests) {
    const item = document.createElement('li');
    item.className = 'notice';
    const name = document.createElement('p');
    name.className = 'notice-title';
    name.textContent = request.name || 'Someone';
    const approve = document.createElement('button');
    approve.type = 'button';
    approve.textContent = 'Accept';
    const reject = document.createElement('button');
    reject.type = 'button';
    reject.textContent = 'Reject';
    const answer = async (accept) => {
      approve.disabled = true;
      reject.disabled = true;
      try {
        await api.answerJoinRequest(state.currentGroup, request.accountId, accept);
        const text = accept
          ? `${request.name || 'That person'} is in the group.`
          : `${request.name || 'That person'} was not added.`;
        $('group-requests-status').textContent = text;
        announce(text);
        await loadJoinRequests();
        if (accept) await refreshGroupAfterJoin();
      } catch (err) {
        approve.disabled = false;
        reject.disabled = false;
        const text = `Nothing changed: ${(err && err.message) || 'unknown error'}.`;
        $('group-requests-status').textContent = text;
        announce(text);
      }
    };
    approve.addEventListener('click', () => void answer(true));
    reject.addEventListener('click', () => void answer(false));
    item.append(name, approve, reject);
    list.append(item);
  }
}

async function loadJoinRequests() {
  const groupId = state.currentGroup;
  if (!groupId) return;
  try {
    const data = await api.joinRequests(groupId);
    const requests = data.requests || [];
    renderJoinRequests(requests);
    const button = $('btn-group-requests');
    if (button) {
      button.textContent = requests.length
        ? `Join requests (${requests.length})`
        : 'Join requests';
    }
    return requests;
  } catch {
    // A plain member gets nothing here; the entry stays hidden.
    return [];
  }
}

async function refreshGroupAfterJoin() {
  try {
    const data = await api.getGroup(state.currentGroup);
    const group = data.group || {};
    const known = knownGroups();
    if (known[group.id]) {
      known[group.id] = { ...known[group.id], members: group.members || [], visibility: group.visibility };
      saveLocalGroups(known);
      const count = (group.members || []).length;
      $('group-presence').textContent = groupPresenceLine(group, count);
    }
  } catch {
    /* the member list catches up on the next sync */
  }
}

function groupPresenceLine(group, count) {
  const members = `${count} ${count === 1 ? 'member' : 'members'}`;
  if (!group || !group.visibility) return members;
  return `${members} · ${group.visibility === 'public' ? 'Public group' : 'Private group'}`;
}

/** Fills in what only the server knows: visibility and whether I am an admin. */
async function refreshGroupAdminBits(groupId) {
  try {
    const data = await api.getGroup(groupId);
    const group = data.group || {};
    const me = state.session && state.session.accountId;
    const isAdmin = Array.isArray(group.admins) && group.admins.includes(me);
    const count = (group.members || []).length;
    const presence = $('group-presence');
    if (presence && state.currentGroup === groupId) {
      presence.textContent = groupPresenceLine(group, count);
    }
    const wrap = $('group-requests-wrap');
    if (wrap) wrap.hidden = !isAdmin;
    if (isAdmin && state.currentGroup === groupId) await loadJoinRequests();
  } catch {
    /* offline: the screen still works, it just says less */
  }
}

// ------------------------------------------------------------ join page ---

let pendingJoinCode = '';

function joinCodeFromHash() {
  const match = /^#join\/([A-Za-z0-9]+)$/.exec(location.hash || '');
  return match ? match[1].toLowerCase() : '';
}

async function openJoinPage(code) {
  pendingJoinCode = code || '';
  showView('join');
  const status = $('join-status');
  const card = $('join-card');
  const done = $('join-done');
  if (done) done.hidden = true;
  if (card) card.hidden = true;
  if (status) status.textContent = 'Looking up this invite.';
  try {
    const data = await api.inviteInfo(code);
    const invite = data.invite || {};
    $('join-group-name').textContent = invite.name || 'A group';
    $('join-invited-by').textContent = `${invite.invitedBy || 'Someone'} invited you. ${
      invite.memberCount || 0
    } ${invite.memberCount === 1 ? 'member' : 'members'}.`;
    $('join-what-happens').textContent =
      invite.visibility === 'public'
        ? 'This is a public group. Press Join and the group admin will accept or reject your request.'
        : 'This is a private group. Press Join and you are added straight away.';
    if (card) card.hidden = false;
    if (status) status.textContent = '';
    announce(`Invite to ${invite.name || 'a group'} from ${invite.invitedBy || 'someone'}.`);
    $('join-title').focus();
  } catch (err) {
    if (status) {
      status.textContent =
        (err && err.status === 404)
          ? 'This invite link is not valid any more. Ask for a new one.'
          : `The invite could not be read: ${(err && err.message) || 'unknown error'}.`;
    }
  }
}

async function joinFromInvite() {
  if (!pendingJoinCode) return;
  if (!state.session) {
    announce('Sign in first, then the invite is used.');
    showView('signin');
    return;
  }
  const button = $('btn-join-group');
  if (button) button.disabled = true;
  try {
    const data = await api.joinByInvite(pendingJoinCode);
    const group = data.group || {};
    const known = knownGroups();
    if (!known[group.id]) {
      known[group.id] = {
        name: group.name,
        members: group.members || [],
        createdBy: group.createdBy,
        visibility: group.visibility,
        keyring: groups.createKeyring(),
        updatedAt: Date.now(),
      };
      saveLocalGroups(known);
      renderGroupList();
    }
    const text = data.pending
      ? `Your request to join ${group.name || 'the group'} is sent. A group admin will accept or reject it.`
      : `You are in ${group.name || 'the group'}.`;
    const done = $('join-done');
    if (done) {
      done.textContent = text;
      done.hidden = false;
    }
    $('join-card').hidden = true;
    announce(text);
    pendingJoinCode = '';
  } catch (err) {
    const status = $('join-status');
    const text = `You were not added: ${(err && err.message) || 'unknown error'}.`;
    if (status) status.textContent = text;
    announce(text);
  } finally {
    if (button) button.disabled = false;
  }
}

async function openGroupScreen(groupId) {
  const known = knownGroups();
  const group = known[groupId];
  if (!group) {
    announce('That group is not on this device.');
    return;
  }
  state.currentGroup = groupId;
  $('group-title').textContent = group.name || 'Group';
  const count = (group.members || []).length;
  $('group-presence').textContent = groupPresenceLine(group, count);
  $('group-menu').hidden = true;
  $('group-member-list').hidden = true;
  $('group-add-panel').hidden = true;
  $('group-rename-panel').hidden = true;
  const invitePanel = $('group-invite-panel');
  if (invitePanel) invitePanel.hidden = true;
  const requestsPanel = $('group-requests-panel');
  if (requestsPanel) requestsPanel.hidden = true;
  const requestsWrap = $('group-requests-wrap');
  if (requestsWrap) requestsWrap.hidden = true;
  showView('group');
  refreshGroupComposerButton();
  renderGroupLog();
  const sourceNode = $('group-history-source');
  const knownSource = state.groupHistorySource.get(groupId);
  if (sourceNode) {
    if (knownSource) {
      sourceNode.textContent = `History came from ${peerName(knownSource)}.`;
      sourceNode.hidden = false;
    } else {
      sourceNode.hidden = true;
      sourceNode.textContent = '';
    }
  }
  announce(`Group ${group.name} open. ${count} members.`);
  void refreshGroupAdminBits(groupId);
  await loadGroupHistory(groupId);
  $('group-log')?.focus();
}

function renderGroupLog() {
  const log = $('group-log');
  if (!log) return;
  const groupId = state.currentGroup;
  const messages = state.groupMessages.get(groupId) || [];
  log.textContent = '';
  if (messages.length === 0) {
    const item = document.createElement('li');
    item.className = 'msg in';
    item.textContent = 'No messages in this group yet.';
    log.append(item);
    return;
  }
  const me = state.session && state.session.accountId;
  for (const message of messages) {
    const item = document.createElement('li');
    item.className = `msg ${message.senderAccountId === me ? 'out' : 'in'}`;
    const who = message.senderAccountId === me ? 'You' : peerName(message.senderAccountId);
    item.setAttribute('aria-label', `${who}, ${formatTime(message.createdAt)}: ${message.text}`);
    if (message.senderAccountId !== me) {
      // A group is many voices: say whose line this is, on screen and to a
      // screen reader, before the message itself.
      const name = document.createElement('span');
      name.className = 'msg-name';
      name.setAttribute('aria-hidden', 'true');
      name.textContent = who;
      item.append(name);
    }
    const groupPayload = parsePollPayload(message.text);
    if (groupPayload && groupPayload.kind === 'vote') {
      // A vote is counted, not shown.
      continue;
    }
    if (groupPayload && groupPayload.kind === 'poll') {
      item.setAttribute(
        'aria-label',
        `${who}, ${formatTime(message.createdAt)}: poll, ${groupPayload.poll.q}`,
      );
      item.append(renderGroupPoll(groupPayload.poll));
      log.append(item);
      continue;
    }
    const bubble = document.createElement('p');
    bubble.className = 'bubble';
    if (message.media && message.media.kind === 'voice') {
      const length = media.formatDuration(message.media.durationMs || 0);
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `Play voice message, ${length}`;
      button.setAttribute('aria-label', `Play the voice message from ${who}, ${length}`);
      button.addEventListener('click', () => void playGroupVoice(message.media, button));
      bubble.append(button);
    } else if (message.media) {
      const size = media.formatBytes(message.media.size || 0);
      const label = `${message.media.name || 'File'}, ${size}`;
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = `Download ${label}`;
      button.setAttribute('aria-label', `Download ${label} from this group`);
      button.addEventListener('click', () => void downloadGroupMedia(message.media, button));
      bubble.append(button);
    } else {
      bubble.textContent = message.text;
    }
    item.append(bubble);
    log.append(item);
  }
}

/** The sealed entries this device holds for a group. */
function groupRawEntries(groupId) {
  let raw = state.groupRaw.get(groupId);
  if (!raw) {
    raw = state.session ? store.getGroupMessages(state.session.accountId, groupId) : [];
    state.groupRaw.set(groupId, raw);
  }
  return raw;
}

/** Decrypts what this device holds and shows it. */
async function rebuildGroupView(groupId) {
  const group = knownGroups()[groupId];
  const raw = groupRawEntries(groupId);
  const decrypted = [];
  if (group) {
    for (const entry of raw) {
      try {
        const text = await groups.openGroupText(group.keyring, entry.iv, entry.ciphertext);
        let mediaInfo = null;
        if (text.startsWith('{')) {
          try {
            const parsed = JSON.parse(text);
            if (parsed && parsed.k === 'media' && parsed.id) mediaInfo = parsed;
          } catch {
            /* an ordinary message that happens to start with a brace */
          }
        }
        decrypted.push({ ...entry, text: mediaInfo ? '' : text, media: mediaInfo });
      } catch {
        // Sealed with a key we do not hold: skip it rather than showing rubbish.
      }
    }
  }
  state.groupMessages.set(groupId, decrypted);
  if (state.currentGroup === groupId) renderGroupLog();
  if (state.view === 'group' && state.currentGroup === groupId && group) {
    const count = decrypted.length;
    $('group-presence').textContent =
      `${(group.members || []).length} members, ${count} message${count === 1 ? '' : 's'}`;
  }
}

/** Reads this device's copy of a group's history. The server keeps none. */
async function loadGroupHistory(groupId) {
  const group = knownGroups()[groupId];
  if (!groupId || !group || !state.session) return;
  state.groupRaw.set(groupId, store.getGroupMessages(state.session.accountId, groupId));
  await rebuildGroupView(groupId);
}

/** Keeps one entry, once, in order, on this device. */
function saveGroupEntry(groupId, entry) {
  const raw = groupRawEntries(groupId);
  if (raw.some((x) => x.id === entry.id)) return false;
  raw.push(entry);
  raw.sort((a, b) => a.createdAt - b.createdAt);
  state.groupRaw.set(groupId, raw);
  if (state.session) store.saveGroupMessages(state.session.accountId, groupId, raw);
  return true;
}

/**
 * Sends one sealed envelope to every other member and keeps a copy here.
 * The server only relays it; no group message is stored there.
 */
async function publishGroupEnvelope(groupId, envelope) {
  const group = knownGroups()[groupId];
  if (!group) return false;
  if (!messenger || messenger.state !== 'online') {
    throw new Error('Not connected right now. A group message needs the connection.');
  }
  const entry = {
    id: crypto.randomId(),
    iv: envelope.iv,
    ciphertext: envelope.ciphertext,
    senderAccountId: state.session.accountId,
    createdAt: Date.now(),
  };
  saveGroupEntry(groupId, entry);
  await rebuildGroupView(groupId);
  const others = (group.members || []).filter((id) => id !== state.session.accountId);
  let delivered = 0;
  for (const memberId of others) {
    try {
      await messenger.sendText(memberId, groups.messageControl({ ...entry, groupId }));
      delivered += 1;
    } catch {
      // One member out of reach must not stop the others.
    }
  }
  if (others.length > 0 && delivered === 0) {
    throw new Error('No one in the group could be reached, so the message stayed on this device.');
  }
  return true;
}

/** A member sent a group message: keep it and say so. */
async function receiveGroupMessage(peerId, payload) {
  const groupId = payload.groupId;
  const group = knownGroups()[groupId];
  if (!group || !payload.id || !payload.iv || !payload.ciphertext) return;
  const added = saveGroupEntry(groupId, {
    id: payload.id,
    iv: payload.iv,
    ciphertext: payload.ciphertext,
    senderAccountId: payload.senderAccountId || peerId,
    createdAt: Number(payload.createdAt) || Date.now(),
  });
  if (!added) return;
  await rebuildGroupView(groupId);
  announce(`New message in the group ${group.name}.`);
}

/** Clears a group's messages on this device only, same as a one-to-one chat. */
function clearCurrentGroupChat() {
  const groupId = state.currentGroup;
  const group = knownGroups()[groupId];
  if (!groupId || !group) return;
  const name = group.name || 'this group';
  askConfirm({
    title: `Clear the chat in ${name}?`,
    text:
      `This deletes the messages on this device only. Everyone else in the group keeps their own copy. ` +
      `This cannot be undone.`,
    yesLabel: `Clear this group's chat`,
    onYes: () => {
      state.groupRaw.set(groupId, []);
      state.groupMessages.set(groupId, []);
      if (state.session) store.saveGroupMessages(state.session.accountId, groupId, []);
      const source = $('group-history-source');
      if (source) {
        source.hidden = true;
        source.textContent = '';
      }
      state.groupHistorySource.delete(groupId);
      renderGroupLog();
      closeConfirm({ focusBack: false });
      announce(`The chat in ${name} is cleared on this device. Everyone else still has their copy.`);
      $('group-log')?.focus();
    },
  });
}

/** The admin removed a group: it leaves the list, what is here stays here. */
function handleGroupDeleted(payload) {
  const groupId = payload.groupId;
  const known = knownGroups();
  const group = known[groupId];
  if (!group) return;
  const name = payload.name || group.name || 'the group';
  delete known[groupId];
  saveLocalGroups(known);
  // The messages stay in this device's storage; only the group leaves the list.
  state.groupMessages.delete(groupId);
  renderGroupList();
  if (state.currentGroup === groupId) {
    state.currentGroup = null;
    showView('groups');
  }
  announce(
    `The admin deleted the group ${name}. What was already on this device stays on this device.`,
  );
}

/** The admin deletes a group for everyone. */
function confirmAdminDeleteGroup() {
  const groupId = state.currentGroup;
  const group = knownGroups()[groupId];
  if (!groupId || !group) return;
  const name = group.name || 'this group';
  askConfirm({
    title: `Delete ${name} for everyone?`,
    text:
      `This cannot be undone. The group and its member list are removed for everybody. ` +
      `Every member gets a message saying the admin deleted it. ` +
      `What each person already has on their own device stays on their device.`,
    yesLabel: `Delete ${name}`,
    onYes: async () => {
      try {
        const result = await api.adminDeleteGroup(groupId);
        const members = (result && result.members) || group.members || [];
        for (const memberId of members) {
          if (memberId === state.session.accountId) continue;
          try {
            await messenger.sendText(
              memberId,
              groups.deletedControl({ groupId, name: (result && result.name) || name }),
            );
          } catch {
            // One member out of reach must not stop the others.
          }
        }
        const known = knownGroups();
        delete known[groupId];
        saveLocalGroups(known);
        state.groupMessages.delete(groupId);
        state.currentGroup = null;
        closeConfirm({ focusBack: false });
        renderGroupList();
        showView('groups');
        announce(`${name} is deleted for everyone.`);
        $('groups-title')?.focus();
      } catch (err) {
        const text = `The group was not deleted: ${(err && err.message) || 'unknown error'}.`;
        setGroupsStatus(text);
        announce(text);
      }
    },
  });
}

/** Says once, in the group screen, which member the history came from. */
function showGroupHistorySource(groupId) {
  const node = $('group-history-source');
  if (!node) return;
  const from = state.groupHistorySource.get(groupId);
  if (!from || state.currentGroup !== groupId) return;
  const text = `History came from ${peerName(from)}.`;
  node.textContent = text;
  node.hidden = false;
  announce(text);
}

/** Asks one member for the history this device is missing. */
async function requestGroupHistory(groupId, peerId) {
  const raw = groupRawEntries(groupId);
  const last = raw.length ? raw[raw.length - 1] : null;
  try {
    await messenger.sendText(
      peerId,
      groups.historyRequestControl({ groupId, after: last ? last.id : null }),
    );
  } catch {
    // They are out of reach; another member may still answer.
  }
}

/** Someone asked us for history: send the next batch of fifty. */
async function answerHistoryRequest(peerId, payload) {
  const groupId = payload.groupId;
  if (!groupId || !state.session) return;
  const raw = groupRawEntries(groupId);
  if (raw.length === 0) return;
  let start = 0;
  if (payload.after) {
    const index = raw.findIndex((x) => x.id === payload.after);
    start = index >= 0 ? index + 1 : 0;
  }
  const batch = [];
  let bytes = 0;
  for (let i = start; i < raw.length && batch.length < 50; i += 1) {
    const entry = raw[i];
    const size = entry.ciphertext.length + entry.iv.length;
    if (batch.length > 0 && bytes + size > 48000) break;
    batch.push(entry);
    bytes += size;
  }
  if (batch.length === 0) return;
  const more = start + batch.length < raw.length;
  try {
    await messenger.sendText(
      peerId,
      groups.historyResponseControl({ groupId, messages: batch, more }),
    );
  } catch {
    // The requester will ask someone else.
  }
}

/** A batch of history arrived: keep it, and ask for the next one if there is more. */
async function receiveHistoryBatch(peerId, payload) {
  const groupId = payload.groupId;
  const group = knownGroups()[groupId];
  if (!group || !Array.isArray(payload.messages)) return;
  const hadHistory = groupRawEntries(groupId).length > 0;
  for (const entry of payload.messages) {
    if (!entry || !entry.id || !entry.iv || !entry.ciphertext) continue;
    saveGroupEntry(groupId, {
      id: entry.id,
      iv: entry.iv,
      ciphertext: entry.ciphertext,
      senderAccountId: entry.senderAccountId || peerId,
      createdAt: Number(entry.createdAt) || 0,
    });
  }
  await rebuildGroupView(groupId);
  if (!hadHistory && payload.messages.length > 0) {
    state.groupHistorySource.set(groupId, peerId);
    showGroupHistorySource(groupId);
  }
  if (payload.more) {
    const raw = groupRawEntries(groupId);
    const last = raw.length ? raw[raw.length - 1] : null;
    try {
      await messenger.sendText(
        peerId,
        groups.historyRequestControl({ groupId, after: last ? last.id : null }),
      );
    } catch {
      // Whatever is left arrives another time.
    }
  }
}

async function sendGroupMessage() {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  const composer = $('group-composer');
  const text = (composer.value || '').trim();
  if (!groupId || !group) return;
  if (!text) {
    announce('Type a message first');
    composer.focus();
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    announce('Not connected right now. A group message needs the connection.');
    return;
  }
  $('btn-group-send').disabled = true;
  try {
    const sealed = await groups.sealGroupText(group.keyring, text);
    await publishGroupEnvelope(groupId, sealed);
    composer.value = '';
    renderGroupLog();
    announce('Sent to the group.');
  } catch (err) {
    // The server answers a removed member the same way it answers anyone asking
    // about a group that is not theirs. Say plainly what that means here.
    const text =
      err instanceof ApiError && err.status === 404
        ? 'You are not in this group any more, so the message was not sent. What you already read stays on this device.'
        : `The group message was not sent: ${(err && err.message) || 'unknown error'}.`;
    announce(text);
    setGroupsStatus(text);
  } finally {
    $('btn-group-send').disabled = false;
  }
}

function leaveCurrentGroup() {
  const groupId = state.currentGroup;
  const known = knownGroups();
  const group = known[groupId];
  if (!groupId || !group) return;
  askConfirm({
    title: `Leave ${group.name}?`,
    text: 'You will stop receiving its messages. What you have already read stays on this device. If you clear the app data, that history is gone for good. You can only come back if someone adds you again.',
    yesLabel: 'Leave the group',
    onYes: async () => {
      try {
        // Rotate first, so the people staying are closed off from anything said
        // after this point, then go.
        await rotateGroupKey(groupId, { exclude: [state.session.accountId] });
        await api.updateGroup(groupId, { leave: true });
        delete known[groupId];
        saveLocalGroups(known);
        state.groupMessages.delete(groupId);
        closeConfirm({ focusBack: false });
        renderGroupList();
        showView('groups');
        announce(`You left ${group.name}.`);
        $('groups-title')?.focus();
      } catch (err) {
        announce(`Leaving did not go through: ${(err && err.message) || 'unknown error'}.`);
      }
    },
  });
}

// ------------------------------------------------------------- chat menu ---

function setChatMenuOpen(open) {
  const menu = $('chat-menu');
  const button = $('btn-chat-menu');
  if (!menu) return;
  menu.hidden = !open;
  if (button) button.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open) {
    const peer = state.currentPeer ? peerName(state.currentPeer) : 'this person';
    $('btn-report-chat').textContent = `Report the chat with ${peer}`;
    $('btn-block-peer').textContent = `Block ${peer}`;
    $('btn-clear-chat').textContent = `Clear the chat with ${peer}`;
    $('btn-report-chat').focus();
    announce('More options open. First: ' + $('btn-report-chat').textContent);
  }
}

function closeChatMenu({ focusButton = true } = {}) {
  const menu = $('chat-menu');
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  $('btn-chat-menu')?.setAttribute('aria-expanded', 'false');
  if (focusButton) {
    $('btn-chat-menu')?.focus();
    announce('More options closed.');
  }
}

/** One confirm panel for the actions that cannot be undone. */
let pendingConfirm = null;

function askConfirm({ title, text, yesLabel, onYes }) {
  const panel = $('confirm-panel');
  if (!panel) return;
  pendingConfirm = onYes;
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('btn-confirm-yes').textContent = yesLabel;
  panel.hidden = false;
  announce(`${title}. ${text}. Press ${yesLabel} to go ahead, or No, go back.`);
  $('btn-confirm-yes').focus();
}

function closeConfirm({ focusBack = true } = {}) {
  const panel = $('confirm-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  pendingConfirm = null;
  if (focusBack) $('btn-chat-menu')?.focus();
}

async function blockCurrentPeer() {
  const peerId = state.currentPeer;
  if (!peerId) return;
  const name = peerName(peerId);
  askConfirm({
    title: `Block ${name}?`,
    text: `${name} will not be able to send you messages. They are not told. You can undo this from your block list later.`,
    yesLabel: `Block ${name}`,
    onYes: async () => {
      try {
        await api.blockPeer(peerId);
        state.messages.delete(peerId);
        state.unread.delete(peerId);
        store.saveMessages(state.session.accountId, peerId, []);
        renderList();
        announce(`${name} is blocked. Their messages will not reach you.`);
        closeConfirm({ focusBack: false });
        closeChatMenu({ focusButton: false });
        showView('list');
      } catch (err) {
        announce(`The block did not go through: ${(err && err.message) || 'unknown error'}.`);
      }
    },
  });
}

function clearCurrentChat() {
  const peerId = state.currentPeer;
  if (!peerId) return;
  const name = peerName(peerId);
  askConfirm({
    title: `Clear the chat with ${name}?`,
    text: `This deletes the messages on this device only. ${name} keeps their own copy. This cannot be undone.`,
    yesLabel: 'Clear this chat',
    onYes: () => {
      state.messages.set(peerId, []);
      store.saveMessages(state.session.accountId, peerId, []);
      renderChat();
      renderList();
      closeConfirm({ focusBack: false });
      closeChatMenu({ focusButton: false });
      announce(`The chat with ${name} is cleared on this device. ${name} still has their copy.`);
      $('log')?.focus();
    },
  });
}

function openChatSearch() {
  const panel = $('search-panel');
  if (!panel) return;
  panel.hidden = false;
  $('chat-search').value = '';
  $('search-results').textContent = '';
  $('search-status').textContent = 'Type a word to look for in this chat.';
  closeChatMenu({ focusButton: false });
  $('chat-search').focus();
  announce('Search in this chat. Type a word to look for.');
}

function closeChatSearch() {
  const panel = $('search-panel');
  if (!panel || panel.hidden) return;
  panel.hidden = true;
  $('btn-chat-menu')?.focus();
  announce('Search closed.');
}

function runChatSearch() {
  const peerId = state.currentPeer;
  const query = ($('chat-search').value || '').trim().toLowerCase();
  const list = $('search-results');
  const status = $('search-status');
  if (!peerId || !list) return;
  list.textContent = '';
  if (query.length < 2) {
    if (status) status.textContent = 'Type at least two letters.';
    return;
  }
  const messages = state.messages.get(peerId) || [];
  const hits = messages.filter((message) => {
    const text = (message.text || '') + ' ' + (message.media ? mediaSummary(message) : '');
    return text.toLowerCase().includes(query);
  });
  if (status) {
    status.textContent = hits.length
      ? `${hits.length} message${hits.length === 1 ? '' : 's'} match.`
      : 'No message in this chat has that word.';
  }
  announce(status ? status.textContent : '');
  for (const message of hits.slice(0, 40)) {
    const item = document.createElement('li');
    item.className = 'notice';
    const button = document.createElement('button');
    button.type = 'button';
    const who = message.direction === 'out' ? 'You' : peerName(peerId);
    const text = message.media ? mediaSummary(message) : message.text || '';
    button.textContent = `${who}, ${formatTime(message.sentAt)}: ${text.slice(0, 80)}`;
    button.addEventListener('click', () => {
      const node = document.getElementById(`msg-${message.baseId}`);
      if (!node) return;
      node.scrollIntoView({ block: 'center' });
      node.focus();
      announce(`Message from ${who}, ${formatTime(message.sentAt)}: ${text.slice(0, 120)}`);
    });
    item.append(button);
    list.append(item);
  }
}

// ------------------------------------------------------------------ video ---

/**
 * Hold the camera button: record a video message on the live camera, and stop
 * when the button is released. No dialog, no second button to press.
 */
async function startHeldVideo() {
  if (!state.currentPeer) {
    announce('Open a chat before recording');
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    const message = 'Not connected right now. A video message needs the connection.';
    showAlert(message);
    announce(message);
    return;
  }
  if (!cameraSupported()) {
    openVideoPicker('camera');
    return;
  }
  if (videoRecording) return;

  clearPendingVideo();
  try {
    if (!camera.isOpen) await camera.open(null);
    videoRecording = camera.startVideoRecording({
      maxMs: 60_000,
      onAutoStop: () => void finishHeldVideo(),
    });
    announce('Recording a video message. Release the button to stop.');
  } catch (err) {
    camera.close();
    videoRecording = null;
    const reason = err && err.name === 'NotAllowedError'
      ? 'Camera permission was refused. Allow the camera for this site, or choose a video from this device.'
      : `The camera could not be opened: ${(err && err.message) || 'unknown error'}.`;
    showAlert(reason);
    announce(reason);
  }
}

async function finishHeldVideo() {
  if (!videoRecording) return;
  const recording = videoRecording;
  videoRecording = null;
  let result;
  try {
    result = await recording.stop();
  } catch (err) {
    announce(`The video could not be saved: ${(err && err.message) || 'unknown error'}`);
    camera.close();
    return;
  }
  camera.close();

  if (!result || !result.blob || result.blob.size === 0) {
    announce('The video was empty, so nothing was recorded.');
    return;
  }
  if (result.durationMs < 500) {
    announce('That video was too short to send. Hold the button while you record.');
    return;
  }

  const type = result.blob.type || 'video/webm';
  const extension = type.includes('mp4') ? 'mp4' : 'webm';
  const file = new File([result.blob], `video-${Date.now()}.${extension}`, { type });
  const limit = media.MEDIA_LIMITS.video;
  if (file.size > limit) {
    const message = `That video is ${media.formatBytes(file.size)}; the limit is ${media.formatBytes(limit)}. Record a shorter one.`;
    showAlert(message);
    announce(message);
    return;
  }

  clearPendingVideo();
  pendingVideo = { file, durationMs: result.durationMs, url: URL.createObjectURL(file) };
  $('video-preview').src = pendingVideo.url;
  $('video-panel').hidden = false;
  const warning = `Video recorded, ${media.formatBytes(file.size)}, ${media.formatDuration(result.durationMs)} long. On a slow mobile connection it takes ${media.uploadTimeWarning(file.size)} to send. Press Send video message to send it, or Cancel video to drop it.`;
  $('video-status').textContent = warning;
  announce(warning);
  $('btn-video-send').focus();
}

function openVideoPicker(source) {
  if (!state.currentPeer) {
    announce('Open a chat before sending a video');
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    const message = 'Not connected right now. A video message needs the connection.';
    showAlert(message);
    announce(message);
    return;
  }
  const input = source === 'gallery' ? $('video-input-gallery') : $('video-input');
  input.value = '';
  input.click();
}

async function handleVideoChosen(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const limit = media.MEDIA_LIMITS.video;
  if (file.size > limit) {
    const message = `That video is ${media.formatBytes(file.size)}. The limit for a video message is ${media.formatBytes(limit)}. Record a shorter one, or choose a smaller file.`;
    showAlert(message);
    announce(message);
    return;
  }

  clearPendingVideo();
  const durationMs = await media.readVideoDuration(file);
  pendingVideo = { file, durationMs, url: URL.createObjectURL(file) };
  $('video-preview').src = pendingVideo.url;
  $('video-panel').hidden = false;

  const warning = `Video, ${media.formatBytes(file.size)}${durationMs ? `, ${media.formatDuration(durationMs)} long` : ''}. On a slow mobile connection it takes ${media.uploadTimeWarning(file.size)} to send. Press Send video message to send it, or Cancel video to drop it.`;
  $('video-status').textContent = warning;
  announce(warning);
  $('btn-video-send').focus();
}

function clearPendingVideo() {
  if (pendingVideo && pendingVideo.url) URL.revokeObjectURL(pendingVideo.url);
  pendingVideo = null;
  const preview = $('video-preview');
  if (preview) {
    preview.pause();
    preview.removeAttribute('src');
  }
  const panel = $('video-panel');
  if (panel) panel.hidden = true;
  const status = $('video-status');
  if (status) status.textContent = '';
}

function cancelVideo() {
  clearPendingVideo();
  announce('Video cancelled. Nothing was sent.');
  $('btn-video').focus();
}

// ------------------------------------------------------------------ files ---

function openFilePicker() {
  if (!state.currentPeer) {
    announce('Open a chat before attaching a file');
    return;
  }
  if (!messenger || messenger.state !== 'online') {
    const message = 'Not connected right now. An attached file needs the connection.';
    showAlert(message);
    announce(message);
    return;
  }
  const input = $('file-input');
  input.value = '';
  input.click();
}

function handleFileChosen(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  const limit = media.MEDIA_LIMITS.file;
  if (file.size > limit) {
    const message = `That file is ${media.formatBytes(file.size)}. The limit for an attachment is ${media.formatBytes(limit)}.`;
    showAlert(message);
    announce(message);
    return;
  }
  if (file.size === 0) {
    const message = 'That file is empty, so there is nothing to send.';
    showAlert(message);
    announce(message);
    return;
  }

  clearPendingFile();
  pendingFile = { file };
  $('file-panel').hidden = false;
  const warning = `Attached ${file.name}, ${media.formatBytes(file.size)}. On a slow mobile connection it takes ${media.uploadTimeWarning(file.size)} to send. Press Send file to send it, or Cancel file to drop it.`;
  $('file-status').textContent = warning;
  announce(warning);
  $('btn-file-send').focus();
}

function clearPendingFile() {
  pendingFile = null;
  const panel = $('file-panel');
  if (panel) panel.hidden = true;
  const status = $('file-status');
  if (status) status.textContent = '';
}

function cancelFile() {
  clearPendingFile();
  announce('Attachment cancelled. Nothing was sent.');
  $('btn-attach').focus();
}

async function sendPendingFile() {
  if (!pendingFile) {
    announce('Attach a file first');
    return;
  }
  $('btn-file-send').disabled = true;
  $('file-status').textContent = 'Sending the file.';
  const ok = await uploadAndSend({
    kind: 'file',
    blob: pendingFile.file,
    mimeType: pendingFile.file.type || 'application/octet-stream',
    name: pendingFile.file.name,
  });
  $('btn-file-send').disabled = false;
  if (ok) {
    clearPendingFile();
    $('composer').focus();
  } else {
    $('file-status').textContent = 'The file was not sent. Press Send file to try again.';
  }
}

// ---------------------------------------------------------------- sending ---

let activeUpload = null; // the XMLHttpRequest of the upload in progress
let uploadCancelled = false;

function showUpload(label) {
  $('upload-wrap').hidden = false;
  $('upload-label').textContent = label;
  $('upload-progress').value = 0;
}

function setUploadProgress(percent, label) {
  const bar = $('upload-progress');
  if (bar) bar.value = Math.max(0, Math.min(100, Math.round(percent)));
  if (label) $('upload-label').textContent = label;
}

function hideUpload() {
  $('upload-wrap').hidden = true;
  $('upload-progress').value = 0;
  activeUpload = null;
  uploadCancelled = false;
}

/**
 * Encrypts, uploads and sends one media message. Returns true when it went out,
 * so the caller knows whether to keep the recording for a retry.
 */
async function uploadAndSend({ kind, blob, mimeType, durationMs, name }) {
  const peerId = state.currentPeer;
  if (!peerId) return false;
  if (!messenger || messenger.state !== 'online') {
    const message = 'Not connected right now. Nothing was sent.';
    showAlert(message);
    announce(message);
    return false;
  }

  const label = kind === 'video' ? 'video message' : kind === 'file' ? 'file' : 'voice message';
  const limit = media.MEDIA_LIMITS[kind];
  if (blob.size > limit) {
    const message = `That ${label} is ${media.formatBytes(blob.size)}; the limit is ${media.formatBytes(limit)}.`;
    showAlert(message);
    announce(message);
    return false;
  }

  try {
    showUpload(`Encrypting the ${label} on this device`);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const sealed = await media.sealBlob(bytes);

    const sizeText = media.formatBytes(sealed.ciphertext.length);
    showUpload(`Uploading the ${label}, ${sizeText}`);
    announce(`Uploading the ${label}, ${sizeText}.`);

    let lastAnnounced = 0;
    const uploaded = await media.uploadMedia({
      serverUrl: cfg.serverUrl || '',
      token: api.token,
      kind,
      recipients: [peerId],
      ciphertext: sealed.ciphertext,
      onStart: (request) => {
        activeUpload = request;
      },
      onProgress: (percent) => {
        setUploadProgress(percent);
        // Announce twice, not sixty times: halfway and done.
        if (percent >= 50 && lastAnnounced < 50) {
          lastAnnounced = 50;
          announce(`Upload half done, ${sizeText} total.`);
        }
      },
    });

    const descriptor = {
      id: uploaded.mediaId,
      key: sealed.mediaKey,
      iv: sealed.mediaIv,
      kind,
      // The name never leaves the device in the clear: it rides inside the
      // end-to-end encrypted envelope, like the text of a message.
      name: name || '',
      mime: mimeType || (kind === 'video' ? 'video/mp4' : kind === 'file' ? 'application/octet-stream' : 'audio/webm'),
      sizeBytes: uploaded.sizeBytes || sealed.ciphertext.length,
      durationMs: Math.round(durationMs || 0),
    };

    const message = await messenger.sendText(peerId, '', { media: descriptor });
    addMessageToChat(peerId, message);
    // Keep our own copy, so playing it back needs no download.
    state.mediaCache.set(descriptor.id, {
      url: URL.createObjectURL(blob),
      blob,
      mime: descriptor.mime,
    });
    renderChat();
    hideUpload();
    sounds.play('message_send');
    const done = `${label[0].toUpperCase()}${label.slice(1)} sent${durationMs ? `, ${media.formatDuration(durationMs)}` : ''}.`;
    announce(done);
    return true;
  } catch (err) {
    const wasCancelled = uploadCancelled || (err && err.code === 'CANCELLED');
    hideUpload();
    if (wasCancelled) {
      const message = `Upload cancelled. The ${label} was not sent. Press Send again whenever you want.`;
      showAlert(message);
      announce(message);
      return false;
    }
    const message = media.mediaErrorMessage(err, kind);
    showAlert(`${message} Press Send again to retry.`);
    announce(`${message} Press Send again to retry.`);
    return false;
  }
}

async function sendPendingVoice() {
  if (!pendingVoice) {
    announce('Record a voice message first');
    return;
  }
  $('btn-rec-send').disabled = true;
  setRecordStatus('Sending the voice message.', { live: true });
  const ok =
    state.recordTarget === 'group'
      ? await sendGroupBlob({
          kind: 'voice',
          blob: pendingVoice.blob,
          mimeType: pendingVoice.mimeType,
          durationMs: pendingVoice.durationMs,
          name: 'voice message',
        })
      : await uploadAndSend({
          kind: 'voice',
          blob: pendingVoice.blob,
          mimeType: pendingVoice.mimeType,
          durationMs: pendingVoice.durationMs,
        });
  if (ok) {
    clearPendingVoice();
    setRecordStatus('Voice message sent.', { live: true });
    (state.recordTarget === 'group' ? $('group-composer') : $('composer')).focus();
  } else {
    $('btn-rec-send').disabled = false;
    setRecordStatus('The voice message was not sent. Press Send voice message to try again.', { live: true });
  }
}

async function sendPendingVideo() {
  if (!pendingVideo) {
    announce('Choose a video first');
    return;
  }
  $('btn-video-send').disabled = true;
  $('video-status').textContent = 'Sending the video message.';
  const ok = await uploadAndSend({
    kind: 'video',
    blob: pendingVideo.file,
    mimeType: pendingVideo.file.type || 'video/mp4',
    durationMs: pendingVideo.durationMs,
  });
  $('btn-video-send').disabled = false;
  if (ok) {
    clearPendingVideo();
    announce('Video message sent.');
    $('btn-video').focus();
  } else {
    $('video-status').textContent = 'The video was not sent. Press Send video message to try again.';
  }
}

// --------------------------------------------------------------- playback ---

function setPlayerStatus(text) {
  const element = $('player-status');
  if (element) element.textContent = text;
}

function stopPlayback() {
  for (const id of ['player-audio', 'player-video']) {
    const element = $(id);
    if (!element) continue;
    element.pause();
    element.hidden = true;
    element.removeAttribute('src');
  }
  playingMediaId = null;
  const bar = $('player-bar');
  if (bar) bar.hidden = true;
  setPlayerStatus('');
  if (state.currentPeer && state.view === 'chat') renderChat();
}

async function playMediaMessage(message) {
  const descriptor = message && message.media;
  if (!descriptor) return;

  if (playingMediaId === descriptor.id) {
    stopPlayback();
    announce('Stopped');
    return;
  }

  const summary = mediaSummary(message);
  const who = message.direction === 'in' ? peerName(message.peerId) : 'you';

  let cached = state.mediaCache.get(descriptor.id);
  if (!cached) {
    announce(`Downloading the ${summary}`);
    setPlayerStatus(`Downloading the ${summary}…`);
    try {
      const ciphertext = await media.downloadMedia({
        serverUrl: cfg.serverUrl || '',
        token: api.token,
        mediaId: descriptor.id,
      });
      const blob = await media.openBlob(ciphertext, descriptor.key, descriptor.iv, descriptor.mime);
      cached = { url: URL.createObjectURL(blob), mime: descriptor.mime };
      state.mediaCache.set(descriptor.id, cached);
    } catch (err) {
      const failure = `The ${summary} could not be played: ${(err && err.message) || 'unknown error'}`;
      showAlert(failure);
      announce(failure);
      setPlayerStatus(failure);
      return;
    }
  }

  const isVideo = descriptor.kind === 'video';
  const element = isVideo ? $('player-video') : $('player-audio');
  const other = isVideo ? $('player-audio') : $('player-video');
  other.pause();
  other.hidden = true;
  other.removeAttribute('src');

  element.src = cached.url;
  element.hidden = false;
  $('player-bar').hidden = false;
  playingMediaId = descriptor.id;
  setPlayerStatus(`Playing the ${summary} from ${who}. The player controls are just below.`);

  element.onended = () => {
    playingMediaId = null;
    announce(`The ${summary} finished`);
    setPlayerStatus(`The ${summary} finished. Press Play again to listen once more.`);
    renderChat();
  };

  try {
    await element.play();
    announce(`Playing the ${summary}`);
  } catch {
    // Autoplay can be blocked; the controls are visible and focusable.
    announce(`The ${summary} is ready. Use the player controls to play it.`);
  }
  renderChat();
}

// ------------------------------------------------------------------ wiring ---

function wireMediaEvents() {
  const recordButton = $('btn-record');
  let pointer = null; // { holdTimer, holding }
  let lastPointerAt = 0;

  const HOLD_DELAY_MS = 300;

  recordButton.addEventListener('pointerdown', (event) => {
    state.recordTarget = 'peer';
    if (event.button !== undefined && event.button !== 0) return;
    pointer = { holding: false, holdTimer: null };
    pointer.holdTimer = setTimeout(() => {
      if (!pointer) return;
      pointer.holding = true;
      void beginRecording('hold');
    }, HOLD_DELAY_MS);
  });

  const endPointer = () => {
    if (!pointer) return;
    clearTimeout(pointer.holdTimer);
    const wasHolding = pointer.holding;
    pointer = null;
    lastPointerAt = Date.now();
    if (wasHolding) void finishRecording();
    else toggleRecordingByTap();
  };

  recordButton.addEventListener('pointerup', endPointer);
  recordButton.addEventListener('pointercancel', () => {
    if (!pointer) return;
    clearTimeout(pointer.holdTimer);
    const wasHolding = pointer.holding;
    pointer = null;
    lastPointerAt = Date.now();
    if (wasHolding) void finishRecording();
  });

  // Keyboard (Enter/Space) and a screen reader's double tap both arrive here
  // without a pointer sequence, so they fall through to the tap behaviour.
  recordButton.addEventListener('click', (event) => {
    state.recordTarget = 'peer';
    if (Date.now() - lastPointerAt < 800) {
      event.preventDefault();
      return;
    }
    toggleRecordingByTap();
  });

  // Alt and R is the whole voice flow from the keyboard: the first press starts
  // recording, the second stops it and sends it with no confirmation step.
  // It works wherever the focus happens to be.
  document.addEventListener('keydown', (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'r' && event.key !== 'R') return;
    event.preventDefault();
    if (recorder && recorder.isRecording) {
      void finishRecording({ sendNow: true });
      return;
    }
    if (recorder) {
      announce('The recording is still starting. Press Alt and R again in a moment.');
      return;
    }
    if (pendingVoice) {
      void sendPendingVoice();
      return;
    }
    void beginRecording('tap');
  });

  $('btn-rec-stop').addEventListener('click', () => void finishRecording());
  $('btn-rec-cancel').addEventListener('click', () => void cancelRecording());

  $('btn-rec-play').addEventListener('click', () => {
    const audio = $('rec-audio');
    if (!pendingVoice) return;
    if (!audio.paused) {
      audio.pause();
      $('btn-rec-play').textContent = 'Play preview';
      announce('Preview paused');
      return;
    }
    void audio
      .play()
      .then(() => {
        $('btn-rec-play').textContent = 'Pause preview';
        announce(`Playing your recording, ${media.formatDuration(pendingVoice.durationMs)}`);
      })
      .catch(() => announce('The preview could not play in this browser'));
  });

  $('btn-rec-send').addEventListener('click', () => void sendPendingVoice());

  $('btn-upload-cancel').addEventListener('click', () => {
    if (!activeUpload) return;
    uploadCancelled = true;
    announce('Cancelling the upload');
    activeUpload.abort();
  });

  $('btn-attach').addEventListener('click', () => setAttachMenuOpen($('attach-menu').hidden));
  $('btn-attach-close').addEventListener('click', () => setAttachMenuOpen(false));
  $('btn-attach-document').addEventListener('click', () => {
    setAttachMenuOpen(false);
    openFilePicker();
  });
  $('btn-attach-gallery').addEventListener('click', () => {
    setAttachMenuOpen(false);
    $('video-input-gallery').click();
  });
  $('btn-attach-poll').addEventListener('click', () => {
    setAttachMenuOpen(false);
    state.pollTarget = 'peer';
    openPollForm();
  });
  $('btn-poll-send').addEventListener('click', () => void sendPoll());
  $('btn-poll-close').addEventListener('click', () => closePollForm());
  $('btn-attach-audio').addEventListener('click', () => {
    setAttachMenuOpen(false);
    state.recordTarget = 'peer';
    if (recorder) void finishRecording();
    else void beginRecording('tap');
  });
  // Poll is not in the menu until it really works: a choice that answers
  // "not ready" is worse than no choice at all.
  $('file-input').addEventListener('change', (event) => handleFileChosen(event));
  $('btn-file-send').addEventListener('click', () => void sendPendingFile());
  $('btn-file-cancel').addEventListener('click', () => cancelFile());

  // The camera button: hold for a video message, a plain press (or Enter) opens
  // the camera for a photo. Two gestures on one button, kept apart by the hold
  // delay so neither surprises the other.
  const cameraButton = $('btn-video');
  let cameraPointer = null;
  let lastCameraPointerAt = 0;
  const CAMERA_HOLD_MS = 350;

  cameraButton.addEventListener('pointerdown', (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    cameraPointer = { holding: false, timer: null };
    cameraPointer.timer = setTimeout(() => {
      if (!cameraPointer) return;
      cameraPointer.holding = true;
      void startHeldVideo();
    }, CAMERA_HOLD_MS);
  });

  const endCameraPointer = () => {
    if (!cameraPointer) return;
    clearTimeout(cameraPointer.timer);
    const wasHolding = cameraPointer.holding;
    cameraPointer = null;
    lastCameraPointerAt = Date.now();
    if (wasHolding) void finishHeldVideo();
  };

  cameraButton.addEventListener('pointerup', endCameraPointer);
  cameraButton.addEventListener('pointercancel', endCameraPointer);

  cameraButton.addEventListener('click', (event) => {
    if (Date.now() - lastCameraPointerAt < 800) {
      event.preventDefault();
      return;
    }
    void openCameraPanel();
  });

  $('btn-camera-shot').addEventListener('click', () => void takePhoto());
  $('btn-camera-switch').addEventListener('click', () => void switchCamera());
  $('btn-camera-close').addEventListener('click', () => closeCamera());
  $('btn-photo-send').addEventListener('click', () => void sendPendingPhoto());
  $('btn-photo-retake').addEventListener('click', () => {
    clearPendingPhoto();
    void openCameraPanel();
  });
  $('btn-photo-cancel').addEventListener('click', () => cancelPhoto());
  // The Gallery entry in the attach menu is the way to a video from the device.
  const galleryVideo = $('btn-video-gallery');
  if (galleryVideo) galleryVideo.addEventListener('click', () => openVideoPicker('gallery'));
  $('video-input').addEventListener('change', (event) => void handleVideoChosen(event));
  $('video-input-gallery').addEventListener('change', (event) => void handleVideoChosen(event));
  $('btn-video-send').addEventListener('click', () => void sendPendingVideo());
  $('btn-video-cancel').addEventListener('click', () => cancelVideo());

  for (const id of ['player-audio', 'player-video']) {
    const element = $(id);
    element.addEventListener('pause', () => {
      if (element.ended) return;
      if (playingMediaId) announce('Paused');
    });
  }
}

/** Called when the chat closes: nothing recorded or half-sent may linger. */
async function discardPendingMedia() {
  stopRecordTimer();
  if (recorder) {
    await recorder.cancel();
    recorder = null;
    setRecordButtonState(false);
  }
  clearPendingVoice();
  clearPendingVideo();
  clearPendingFile();
  clearPendingPhoto();
  if (videoRecording) {
    videoRecording = null;
  }
  camera.close();
  const cameraPanel = $('camera-panel');
  if (cameraPanel) cameraPanel.hidden = true;
  hideUpload();
}
