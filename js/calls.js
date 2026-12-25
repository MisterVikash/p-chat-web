/**
 * P-Chat voice and video calls.
 *
 * Signalling rides the existing end-to-end encrypted message channel: a call
 * control message is an ordinary sealed text envelope with a fixed prefix, so
 * the server still sees nothing but ciphertext and needs no new route. That also
 * gives the media path its integrity for free: the SDP (and therefore the DTLS
 * fingerprints) travels inside the E2EE envelope, so a hostile server cannot
 * swap it. Each side also sends its own fingerprint next to the SDP and compares
 * it with the one in the received SDP before accepting the call.
 *
 * Media is plain WebRTC (DTLS-SRTP), so it is already end-to-end encrypted
 * between the two browsers; a TURN relay would only forward packets it cannot
 * read. TURN is a fallback for restrictive networks and is configured in
 * ICE_SERVERS below.
 */

export const CONTROL_PREFIX = 'PCHATCALL/1 ';

const RING_TIMEOUT_MS = 45000;
// Candidates are gathered this long before going out as one frame, so a call
// setup costs a handful of messages instead of dozens.
const ICE_BATCH_MS = 300;
// How long the server may hold a call control message for an offline person.
const CONTROL_TTL_SECONDS = 60;
// An invite older than this is not worth ringing for: the caller has given up.
const STALE_INVITE_MS = 90000;
const ICE_FAIL_GRACE_MS = 12000;
const CONNECT_TIMEOUT_MS = 25000;

/**
 * What a call uses when the server cannot hand out relay credentials: STUN only,
 * so the call connects whenever the two networks can reach each other. The TURN
 * servers themselves come from GET /api/v1/turn/credentials, because a TURN
 * credential in a public file would let anyone spend the relay quota.
 */
const FALLBACK_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  { urls: ['stun:stun.cloudflare.com:3478'] },
];

const FINGERPRINT_RE = /^a=fingerprint:\s*(\S+)\s+([0-9A-Fa-f:]{32,})/gm;

/** All DTLS fingerprints present in an SDP, normalised to lower case hex. */
function fingerprintsOf(sdp) {
  const out = [];
  if (!sdp) return out;
  FINGERPRINT_RE.lastIndex = 0;
  let match;
  while ((match = FINGERPRINT_RE.exec(sdp))) out.push(match[2].replace(/:/g, '').toLowerCase());
  return out;
}

function randomCallId() {
  const bytes = new Uint8Array(9);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  if (minutes === 0) return `${seconds} second${seconds === 1 ? '' : 's'}`;
  return `${minutes} minute${minutes === 1 ? '' : 's'} ${seconds} second${seconds === 1 ? '' : 's'}`;
}

/**
 * The ring: the sound file the app ships with, looped. If the file cannot play
 * (missing, or the browser will not start it), a short WebAudio beep takes over
 * so a call is never silent.
 */
class Ringer {
  constructor() {
    this.context = null;
    this.timer = null;
    this.kind = null;
    this.audio = null;
  }

  start(kind) {
    this.stop();
    this.kind = kind;
    if (this.playFile(kind)) return;
    void this.startBeep(kind);
  }

  /** Returns true when the file took over, so the beep must stay quiet. */
  playFile(kind) {
    try {
      const audio = new Audio('sounds/call_ring.mp3');
      audio.loop = true;
      // The person being called hears it louder than the caller's ringback.
      audio.volume = kind === 'incoming' ? 0.7 : 0.45;
      this.audio = audio;
      const fallback = () => {
        if (this.audio !== audio) return;
        this.audio = null;
        void this.startBeep(kind);
      };
      audio.addEventListener('error', fallback, { once: true });
      const started = audio.play();
      if (started && typeof started.catch === 'function') started.catch(fallback);
      return true;
    } catch {
      return false;
    }
  }

  async startBeep(kind) {
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!this.context) this.context = new Ctx();
      if (this.context.state === 'suspended') await this.context.resume();
    } catch {
      return;
    }
    const beep = () => this.beep();
    beep();
    // Incoming rings twice as fast as the ringback the caller hears.
    this.timer = setInterval(beep, kind === 'incoming' ? 1800 : 3000);
  }

  beep() {
    const ctx = this.context;
    if (!ctx) return;
    const now = ctx.currentTime;
    const tones = this.kind === 'incoming' ? [880, 660] : [440];
    tones.forEach((frequency, index) => {
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, now + index * 0.45);
      gain.gain.exponentialRampToValueAtTime(0.12, now + index * 0.45 + 0.04);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + index * 0.45 + 0.4);
      oscillator.connect(gain).connect(ctx.destination);
      oscillator.start(now + index * 0.45);
      oscillator.stop(now + index * 0.45 + 0.42);
    });
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.kind = null;
    if (this.audio) {
      try {
        this.audio.pause();
        this.audio.currentTime = 0;
      } catch {
        /* the element may already be gone */
      }
      this.audio = null;
    }
  }
}

/**
 * One call at a time, per tab. The UI lives in index.html; this class only
 * fills it in and keeps the screen reader announcements honest.
 */
export class CallSession {
  constructor({ messenger, announce, showAlert, getAccountId, getPeerName, getPeerId, getIceServers, playSound }) {
    this.messenger = messenger;
    this.playSound = playSound || (() => {});
    this.getIceServers = getIceServers || null;
    this.announce = announce || (() => {});
    this.showAlert = showAlert || (() => {});
    this.getAccountId = getAccountId || (() => null);
    this.getPeerName = getPeerName || (() => 'the other person');
    this.getPeerId = getPeerId || (() => null);

    this.state = 'idle';
    this.callId = null;
    this.peerId = null;
    this.video = false;
    this.pc = null;
    this.localStream = null;
    this.remoteStream = null;
    this.pendingCandidates = [];
    this.iceBatch = [];
    this.iceBatchTimer = null;
    this.remoteFingerprint = null;
    this.muted = false;
    this.cameraOn = false;
    this.volume = 1;
    this.startedAt = null;
    this.connectedAt = null;
    this.ringTimer = null;
    this.connectTimer = null;
    this.durationTimer = null;
    this.failedTimer = null;
    this.ringer = new Ringer();
    this.bound = false;
    this.lastEndReason = null;
  }

  // ------------------------------------------------------------------ dom ---

  el(id) {
    return document.getElementById(id);
  }

  /** Binds the call buttons. Safe to call once, after the DOM exists. */
  attach() {
    if (this.bound) return;
    this.bound = true;

    this.el('btn-call-audio')?.addEventListener('click', () => this.startCall({ video: false }));
    this.el('btn-call-video-start')?.addEventListener('click', () => this.startCall({ video: true }));
    this.el('btn-call-answer')?.addEventListener('click', () => this.answer());
    this.el('btn-call-audio-unblock')?.addEventListener('click', () => this.unblockAudio());
    this.el('btn-call-switch-camera')?.addEventListener('click', () => void this.switchCamera());
    this.el('btn-call-decline')?.addEventListener('click', () => this.decline());
    this.el('btn-call-end')?.addEventListener('click', () => this.end('hangup', true));
    this.el('btn-call-mute')?.addEventListener('click', () => this.toggleMute());
    this.el('btn-call-camera')?.addEventListener('click', () => this.toggleCamera());
    this.el('btn-call-speaker')?.addEventListener('click', () => this.toggleSpeaker());
    this.el('btn-call-volume-down')?.addEventListener('click', () => this.changeVolume(-0.2));
    this.el('btn-call-volume-up')?.addEventListener('click', () => this.changeVolume(0.2));
    this.el('btn-call-time')?.addEventListener('click', () => this.announceDuration());

    // Escape declines a ringing call. It never hangs up an active call: Escape
    // already means "back to the chat list" elsewhere in the app.
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      if (this.state === 'incoming') {
        event.preventDefault();
        this.decline();
      }
    });
  }

  setStatus(text) {
    const status = this.el('call-status');
    if (status) status.textContent = text;
  }

  /** Initials in the round placeholder, so the screen shows a person, not a line. */
  setAvatar(name) {
    const node = this.el('call-avatar');
    if (!node) return;
    const words = String(name || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const initials = words.length
      ? words.slice(0, 2).map((word) => word[0]).join('').toUpperCase()
      : '?';
    node.textContent = initials;
  }

  showPanel(visible) {
    const panel = this.el('call-panel');
    if (!panel) return;
    panel.hidden = !visible;
  }

  focusPanel() {
    const panel = this.el('call-panel');
    if (panel) panel.focus();
  }

  // ------------------------------------------------------------- signalling ---

  /**
   * Sends one control message. Always takes the peer and call id explicitly:
   * a "busy" answer belongs to the caller's call, not to the call this tab is
   * already in, and must never overwrite the running call's ids.
   */
  async sendControlTo(peerId, callId, type, payload) {
    if (!peerId) return false;
    if (!this.messenger || this.messenger.state !== 'online') {
      this.showAlert('Not connected right now, so the call cannot be set up.');
      this.announce('Not connected. The call cannot start.');
      return false;
    }
    const body = JSON.stringify({ pchatCall: 1, type, callId, sentAt: Date.now(), ...payload });
    try {
      // Call control must not wait days in the server's queue: invite, answer
      // and ice are worth a minute at most.
      await this.messenger.sendText(peerId, CONTROL_PREFIX + body, {
        ttlSeconds: CONTROL_TTL_SECONDS,
      });
      return true;
    } catch (err) {
      this.announce(`Call message could not be sent: ${err.message}`);
      return false;
    }
  }

  sendControl(type, payload) {
    return this.sendControlTo(this.peerId, this.callId, type, payload);
  }

  /**
   * Called by app.js for every incoming message before it reaches the chat log.
   * Returns true when the message was a call control message and was consumed.
   */
  handleControl(peerId, text) {
    if (typeof text !== 'string' || !text.startsWith(CONTROL_PREFIX)) return false;
    let frame;
    try {
      frame = JSON.parse(text.slice(CONTROL_PREFIX.length));
    } catch {
      return true;
    }
    if (!frame || frame.pchatCall !== 1) return true;
    void this.onControl(peerId, frame);
    return true;
  }

  async onControl(peerId, frame) {
    switch (frame.type) {
      case 'invite': {
        // A queued invite can arrive long after the caller gave up. Ringing
        // then is worse than nothing, so it is dropped and declined quietly.
        const age = typeof frame.sentAt === 'number' ? Date.now() - frame.sentAt : 0;
        if (age > STALE_INVITE_MS) {
          this.announce('A call invite arrived too late, so it was ignored.');
          void this.sendControlTo(peerId, frame.callId, 'decline', { reason: 'expired' });
          return;
        }
        return this.onInvite(peerId, frame);
      }
      case 'answer':
        return this.onAnswer(peerId, frame);
      case 'ice':
        return this.onRemoteCandidate(frame);
      case 'decline':
        if (this.callId === frame.callId && (this.state === 'outgoing' || this.state === 'connecting')) {
          this.finish('declined');
          this.announce(`${this.getPeerName(peerId)} declined the call.`);
        }
        return;
      case 'busy':
        if (this.callId === frame.callId && this.state === 'outgoing') {
          this.finish('busy');
          this.announce(`${this.getPeerName(peerId)} is on another call.`);
        }
        return;
      case 'end':
        if (this.callId !== frame.callId) return;
        return this.finish(frame.reason || 'remote-end', peerId);
      default:
        return;
    }
  }

  /**
   * Candidates can arrive one by one (older clients) or as a batch (Android
   * sends a `candidates` array, and so do we now). Both shapes are accepted:
   * dropping the array would mean hearing only the first candidate of each
   * batch and taking much longer to connect, or not connecting at all.
   */
  async onRemoteCandidate(frame) {
    if (this.callId !== frame.callId) return;
    const batch = Array.isArray(frame.candidates)
      ? frame.candidates.filter(Boolean)
      : frame.candidate
        ? [frame.candidate]
        : [];
    if (batch.length === 0) return;
    if (!this.pc || !this.pc.remoteDescription) {
      this.pendingCandidates.push(...batch);
      return;
    }
    for (const candidate of batch) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        /* a candidate for a gone connection is not an error worth showing */
      }
    }
  }

  /** Drops a batch that has not gone out yet: it belongs to a finished call. */
  clearIceBatch() {
    if (this.iceBatchTimer) {
      clearTimeout(this.iceBatchTimer);
      this.iceBatchTimer = null;
    }
    this.iceBatch = [];
  }

  async flushCandidates() {
    const queued = this.pendingCandidates;
    this.pendingCandidates = [];
    for (const candidate of queued) {
      try {
        await this.pc.addIceCandidate(candidate);
      } catch {
        /* ignore */
      }
    }
  }

  // ------------------------------------------------------------ peer setup ---

  /**
   * One connection shape for audio and video: both directions are negotiated up
   * front, so switching the camera on later is a replaceTrack and needs no
   * renegotiation (and no extra round trip over the message channel).
   */
  /**
   * Relay credentials for this call, straight from the server so the Metered key
   * never reaches the browser. Falls back to STUN when the endpoint is missing,
   * the session expired, or the relay is out of quota: a call that might connect
   * directly is better than no call at all.
   */
  async resolveIceServers() {
    if (!this.getIceServers) return FALLBACK_ICE_SERVERS;
    try {
      const servers = await this.getIceServers();
      if (Array.isArray(servers) && servers.length > 0) {
        return servers.concat(
          FALLBACK_ICE_SERVERS.filter((entry) => String(entry.urls).includes('stun:')),
        );
      }
    } catch {
      /* fall through to STUN only */
    }
    return FALLBACK_ICE_SERVERS;
  }

  createPeer({ precreate = false, iceServers = FALLBACK_ICE_SERVERS } = {}) {
    const pc = new RTCPeerConnection({ iceServers, iceCandidatePoolSize: 2 });
    this.pc = pc;

    // The caller lays down both m-lines itself so a later camera switch is only
    // a replaceTrack. The callee must not: its transceivers come from the
    // received offer, otherwise the tracks would land on transceivers that the
    // negotiated session never uses and one direction would stay silent.
    if (precreate) {
      pc.addTransceiver('audio', { direction: 'sendrecv' });
      pc.addTransceiver('video', { direction: 'sendrecv' });
    }

    // One frame per candidate would be a request every few hundred
    // milliseconds during setup, so candidates are gathered for a moment and
    // sent together: the same shape Android sends.
    pc.addEventListener('icecandidate', (event) => {
      if (!event.candidate) return;
      this.iceBatch.push(event.candidate.toJSON());
      if (this.iceBatchTimer) return;
      this.iceBatchTimer = setTimeout(() => {
        this.iceBatchTimer = null;
        const batch = this.iceBatch;
        this.iceBatch = [];
        if (batch.length === 0) return;
        // The single field stays for older receivers; the array carries all.
        void this.sendControl('ice', { candidate: batch[0], candidates: batch });
      }, ICE_BATCH_MS);
    });

    pc.addEventListener('track', (event) => {
      this.remoteStream = this.remoteStream || new MediaStream();
      this.remoteStream.addTrack(event.track);
      const audio = this.el('call-remote-audio');
      if (audio) {
        audio.srcObject = this.remoteStream;
        audio.volume = this.volume;
        const started = audio.play();
        if (started && typeof started.catch === 'function') {
          started.catch(() => this.audioHeld());
        }
      }
      const video = this.el('call-remote-video');
      if (video) {
        video.srcObject = this.remoteStream;
        if (event.track.kind === 'video') {
          video.hidden = false;
          video.play().catch(() => {});
        }
      }
    });

    pc.addEventListener('connectionstatechange', () => this.onConnectionState(pc.connectionState));
    return pc;
  }

  async localMedia({ video }) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('This browser cannot use the microphone.');
    }
    const constraints = {
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: video ? { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 20 } } : false,
    };
    return navigator.mediaDevices.getUserMedia(constraints);
  }

  useLocalTracks(stream) {
    this.localStream = stream;
    for (const track of stream.getTracks()) {
      const sender = this.pc.getTransceivers().find((t) => t.receiver.track.kind === track.kind)?.sender;
      if (sender) sender.replaceTrack(track);
    }
  }

  verifyRemoteFingerprint(expected, sdp) {
    if (!expected) return false;
    const normalised = String(expected).replace(/:/g, '').toLowerCase();
    return fingerprintsOf(sdp).includes(normalised);
  }

  // ------------------------------------------------------------- out / in ---

  /**
   * Wakes the audio element up inside the user's own click. A browser only
   * lets sound start from a gesture, so doing it here, before any await, is
   * what keeps the call audible without a second press later.
   */
  primeAudio() {
    const audio = this.el('call-remote-audio');
    if (audio) {
      audio.muted = false;
      try {
        const played = audio.play();
        if (played && typeof played.catch === 'function') played.catch(() => {});
      } catch {
        /* the button below covers it */
      }
    }
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        this.audioContext = this.audioContext || new Ctx();
        if (this.audioContext.state === 'suspended') void this.audioContext.resume();
      }
    } catch {
      /* an audio context is a bonus, never a requirement */
    }
  }

  /**
   * The browser held the audio back. There is exactly one useful thing to do,
   * so say it once, put the button that does it in front of the person, and
   * stop talking about the screen.
   */
  audioHeld() {
    const button = this.el('btn-call-audio-unblock');
    if (button) {
      button.hidden = false;
      button.focus();
    }
    this.setStatus('The call audio is waiting for you. Press Start the call audio.');
    this.announce(
      'The call audio is waiting. A button called Start the call audio is ready. Press it.',
    );
  }

  /** Tries the audio again, from the button's own click. */
  unblockAudio() {
    const audio = this.el('call-remote-audio');
    const button = this.el('btn-call-audio-unblock');
    const done = () => {
      if (button) button.hidden = true;
      this.setStatus('Call audio is on.');
      this.announce('Call audio is on.');
      this.el('btn-call-mute')?.focus();
    };
    if (!audio) {
      done();
      return;
    }
    audio.muted = false;
    try {
      const played = audio.play();
      if (played && typeof played.then === 'function') {
        played.then(done).catch(() => {
          if (button) button.focus();
          this.setStatus('The browser still will not start the audio. Check the volume, then press again.');
          this.announce('The browser still will not start the audio. Press the button again.');
        });
        return;
      }
    } catch {
      /* fall through to the message below */
    }
    done();
  }

  async startCall({ video = false } = {}) {
    this.primeAudio();
    const peerId = this.getPeerId();
    if (!peerId) {
      this.announce('Open a chat first, then start the call.');
      return;
    }
    if (this.state !== 'idle') {
      this.announce('A call is already running.');
      return;
    }

    this.peerId = peerId;
    this.callId = randomCallId();
    this.video = Boolean(video);
    this.muted = false;
    this.cameraOn = Boolean(video);
    this.remoteStream = new MediaStream();
    this.pendingCandidates = [];
    this.iceBatch = [];
    this.clearIceBatch();
    this.lastEndReason = null;

    const name = this.getPeerName(peerId);
    this.setState('outgoing');
    this.showPanel(true);
    this.setStatus(`Calling ${name}…`);
    this.el('call-peer').textContent = name;
    this.el('call-incoming').hidden = true;
    this.el('call-active').hidden = false;
    this.el('call-remote-video').hidden = true;
    this.announce(video ? `Video call to ${name}. Calling.` : `Calling ${name}.`);
    this.el('btn-call-end')?.focus();

    try {
      const iceServers = await this.resolveIceServers();
      const stream = await this.localMedia({ video: this.video });
      this.createPeer({ precreate: true, iceServers });
      this.useLocalTracks(stream);
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      const sent = await this.sendControl('invite', {
        video: this.video,
        sdp: this.pc.localDescription.sdp,
        fp: fingerprintsOf(this.pc.localDescription.sdp)[0] || null,
      });
      if (!sent) {
        this.finish('send-failed');
        return;
      }
    } catch (err) {
      this.showAlert(`Call could not start: ${err.message}`);
      this.announce(`Call shuru nahi hui: ${err.message}`);
      this.finish('media-failed');
      return;
    }

    this.ringer.start('ringback');
    this.ringTimer = setTimeout(() => {
      if (this.state === 'outgoing') {
        void this.sendControl('end', { reason: 'no-answer' });
        this.finish('no-answer');
        this.announce(`${name} did not answer.`);
      }
    }, RING_TIMEOUT_MS);
    this.connectTimer = setTimeout(() => {
      if (this.state === 'outgoing' || this.state === 'connecting') {
        this.announce('The call did not connect. The two of you are on different networks.');
        void this.sendControl('end', { reason: 'no-connection' });
        this.finish('no-connection');
      }
    }, CONNECT_TIMEOUT_MS);
  }

  async onInvite(peerId, frame) {
    if (this.state !== 'idle') {
      if (this.state === 'outgoing' && this.peerId === peerId) {
        // Both pressed call at the same moment: the lower account id keeps its
        // outgoing call, the other side answers the incoming one.
        const mine = String(this.getAccountId() || '');
        if (mine && mine < String(peerId)) {
          void this.sendControl('busy', {});
          return;
        }
        this.finish('glare');
      } else {
        await this.sendControlTo(peerId, frame.callId, 'busy', {});
        return;
      }
    }

    if (!frame.sdp) return;
    this.callId = frame.callId;
    this.peerId = peerId;
    this.video = Boolean(frame.video);
    this.remoteFingerprint = frame.fp || null;
    this.remoteStream = new MediaStream();
    this.pendingCandidates = [];
    this.iceBatch = [];
    this.clearIceBatch();
    this.offerSdp = frame.sdp;
    this.muted = false;
    this.cameraOn = false;
    this.lastEndReason = null;

    const name = this.getPeerName(peerId);
    this.setState('incoming');
    this.showPanel(true);
    this.setStatus(`Incoming ${this.video ? 'video ' : ''}call from ${name}`);
    this.el('call-peer').textContent = name;
    this.setAvatar(name);
    this.el('call-incoming').hidden = false;
    this.el('call-active').hidden = true;
    this.el('call-remote-video').hidden = true;
    const status = this.el('call-status');
    if (status) status.setAttribute('aria-live', 'assertive');
    this.announce(
      `Incoming ${this.video ? 'video ' : ''}call from ${name}. Press Enter to answer, Escape to decline.`,
    );
    if (navigator.vibrate) {
      try {
        navigator.vibrate([400, 300, 400, 300, 400]);
      } catch {
        /* vibration is a bonus, never a requirement */
      }
    }
    await this.ringer.start('incoming');
    this.el('btn-call-answer')?.focus();
    this.ringTimer = setTimeout(() => {
      if (this.state === 'incoming') {
        void this.sendControl('end', { reason: 'missed' });
        this.finish('missed');
        this.announce(`Missed call from ${name}.`);
      }
    }, RING_TIMEOUT_MS);
  }

  async answer() {
    if (this.state !== 'incoming') return;
    this.primeAudio();
    this.playSound('answer_call');
    this.setState('connecting');
    this.ringer.stop();
    if (this.ringTimer) clearTimeout(this.ringTimer);
    this.ringTimer = null;
    this.setStatus('Connecting…');
    this.el('call-incoming').hidden = true;
    this.el('call-active').hidden = false;
    const status = this.el('call-status');
    if (status) status.setAttribute('aria-live', 'polite');
    this.announce('Answering. Connecting.');

    try {
      const iceServers = await this.resolveIceServers();
      const stream = await this.localMedia({ video: this.video });
      this.createPeer({ iceServers });
      await this.pc.setRemoteDescription({ type: 'offer', sdp: this.offerSdp });
      // Chrome builds transceivers from a remote offer as recvonly, so an answer
      // would carry our voice nowhere. The offer is sendrecv, so it is legal for
      // the answer to send too.
      for (const transceiver of this.pc.getTransceivers()) {
        if (transceiver.direction === 'recvonly') transceiver.direction = 'sendrecv';
      }
      this.useLocalTracks(stream);
      if (this.video) this.cameraOn = true;
      if (!this.verifyRemoteFingerprint(this.remoteFingerprint, this.offerSdp)) {
        await this.sendControl('end', { reason: 'fingerprint' });
        this.finish('fingerprint');
        this.announce('Call stopped: the fingerprint did not match.');
        return;
      }
      const answer = await this.pc.createAnswer();
      await this.pc.setLocalDescription(answer);
      await this.sendControl('answer', {
        sdp: this.pc.localDescription.sdp,
        fp: fingerprintsOf(this.pc.localDescription.sdp)[0] || null,
      });
      await this.flushCandidates();
    } catch (err) {
      await this.sendControl('end', { reason: 'media-failed' });
      this.finish('media-failed');
      this.announce(`Call answer nahi ho payi: ${err.message}`);
      return;
    }

    this.connectTimer = setTimeout(() => {
      if (this.state === 'connecting') {
        this.announce('The call did not connect. The two of you are on different networks.');
        void this.sendControl('end', { reason: 'no-connection' });
        this.finish('no-connection');
      }
    }, CONNECT_TIMEOUT_MS);
    this.el('call-panel')?.focus();
  }

  async onAnswer(peerId, frame) {
    if (this.callId !== frame.callId || !this.pc || this.state !== 'outgoing') return;
    if (!frame.sdp) return;
    this.setState('connecting');
    this.ringer.stop();
    if (this.ringTimer) clearTimeout(this.ringTimer);
    this.ringTimer = null;
    this.setStatus('Connecting…');
    this.announce('Answered. Connecting.');

    try {
      await this.pc.setRemoteDescription({ type: 'answer', sdp: frame.sdp });
      if (!this.verifyRemoteFingerprint(frame.fp, frame.sdp)) {
        await this.sendControl('end', { reason: 'fingerprint' });
        this.finish('fingerprint');
        this.announce('Call stopped: the fingerprint did not match.');
        return;
      }
      await this.flushCandidates();
    } catch (err) {
      this.announce(`Call connect nahi hui: ${err.message}`);
      this.finish('setup-failed');
    }
  }

  onConnectionState(next) {
    if (next === 'connected') {
      if (this.connectTimer) clearTimeout(this.connectTimer);
      this.connectTimer = null;
      this.connectedAt = this.connectedAt || Date.now();
      this.setState('active');
      this.setStatus(this.video ? 'Video call in progress' : 'Call in progress');
      this.announce('Connected. Call shuru.');
      this.startDurationTimer();
      return;
    }

    if (next === 'disconnected') {
      this.setStatus('Connection unstable, reconnecting…');
      this.announce('The connection is weak. Reconnecting.');
      return;
    }

    if (next === 'failed') {
      this.setStatus('Connection lost');
      this.announce('The connection dropped.');
      if (!this.failedTimer) {
        this.failedTimer = setTimeout(() => {
          if (this.state === 'active' || this.state === 'connecting') this.finish('connection-lost');
        }, ICE_FAIL_GRACE_MS);
      }
    }
  }

  startDurationTimer() {
    this.stopDurationTimer();
    const tick = () => {
      const target = this.el('call-duration');
      if (target && this.connectedAt) target.textContent = formatDuration(Date.now() - this.connectedAt);
    };
    tick();
    this.durationTimer = setInterval(tick, 1000);
  }

  stopDurationTimer() {
    if (this.durationTimer) clearInterval(this.durationTimer);
    this.durationTimer = null;
  }

  announceDuration() {
    if (!this.connectedAt) {
      this.announce('The call has not connected yet.');
      return;
    }
    this.announce(`Call chal rahi hai: ${formatDuration(Date.now() - this.connectedAt)}.`);
  }

  // ---------------------------------------------------------------- controls ---

  toggleMute() {
    if (!this.localStream) return;
    this.muted = !this.muted;
    for (const track of this.localStream.getAudioTracks()) track.enabled = !this.muted;
    const button = this.el('btn-call-mute');
    if (button) button.setAttribute('aria-pressed', String(this.muted));
    const label = this.el('call-mute-label');
    if (label) label.textContent = this.muted ? 'Muted' : 'Mute';
    button?.setAttribute(
      'aria-label',
      this.muted ? 'Unmute the microphone' : 'Mute the microphone',
    );
    this.playSound(this.muted ? 'mute_audio' : 'unmute_audio');
    this.announce(this.muted ? 'Muted. Your voice is not going out.' : 'Unmuted. Your voice is going out.');
  }

  /**
   * Front to back camera, without dropping the call. Only meaningful on a phone
   * with two cameras; everywhere else the browser simply returns the same one.
   */
  async switchCamera() {
    if (this.state !== 'active' && this.state !== 'connecting') return;
    if (!this.cameraOn) {
      this.announce('The camera is off. Turn it on first.');
      return;
    }
    const sender = this.pc?.getTransceivers().find((t) => t.receiver.track.kind === 'video')?.sender;
    if (!sender) return;
    this.facing = this.facing === 'environment' ? 'user' : 'environment';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: this.facing,
          width: { ideal: 640 },
          height: { ideal: 360 },
          frameRate: { ideal: 15, max: 20 },
        },
      });
      const track = stream.getVideoTracks()[0];
      if (!track) return;
      for (const old of this.localStream?.getVideoTracks() || []) {
        old.stop();
        this.localStream.removeTrack(old);
      }
      this.localStream?.addTrack(track);
      await sender.replaceTrack(track);
      this.announce(
        this.facing === 'environment' ? 'Using the back camera.' : 'Using the front camera.',
      );
    } catch {
      this.announce('The other camera is not available on this device.');
    }
  }

  async toggleCamera() {
    if (this.state !== 'active' && this.state !== 'connecting') return;
    const sender = this.pc?.getTransceivers().find((t) => t.receiver.track.kind === 'video')?.sender;
    if (!sender) return;

    if (this.cameraOn) {
      sender.replaceTrack(null);
      for (const track of this.localStream?.getVideoTracks() || []) {
        track.stop();
        this.localStream.removeTrack(track);
      }
      this.cameraOn = false;
      this.video = false;
      this.el('call-remote-video').hidden = true;
      this.el('btn-call-camera')?.setAttribute('aria-pressed', 'false');
      this.el('btn-call-camera')?.setAttribute('aria-label', 'Turn the camera on');
      const offLabel = this.el('call-camera-label');
      if (offLabel) offLabel.textContent = 'Camera';
      this.announce('Camera off. Only your voice is going out.');
      return;
    }

    this.announce('Turning the camera on. Video uses about 8 MB a minute of data.');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 15, max: 20 } },
      });
      const track = stream.getVideoTracks()[0];
      this.localStream?.addTrack(track);
      await sender.replaceTrack(track);
      this.cameraOn = true;
      this.video = true;
      this.el('btn-call-camera')?.setAttribute('aria-pressed', 'true');
      this.el('btn-call-camera')?.setAttribute('aria-label', 'Turn the camera off');
      const onLabel = this.el('call-camera-label');
      if (onLabel) onLabel.textContent = 'Camera on';
      this.setStatus('Video call in progress');
      this.announce('Camera on. Video is going out.');
    } catch (err) {
      this.announce(`Camera nahi khuli: ${err.message}`);
    }
  }

  async toggleSpeaker() {
    const audio = this.el('call-remote-audio');
    if (!audio) return;
    if (typeof audio.setSinkId !== 'function') {
      this.announce('This browser cannot switch speakers. Use the volume.');
      return;
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const outputs = devices.filter((device) => device.kind === 'audiooutput');
      if (outputs.length < 2) {
        this.announce('Only one speaker was found, so there is nothing to switch.');
        return;
      }
      const next = audio.sinkId === outputs[0].deviceId ? outputs[1].deviceId : outputs[0].deviceId;
      await audio.setSinkId(next);
      const label = outputs.find((device) => device.deviceId === next)?.label || 'doosra speaker';
      this.announce(`Awaaz ab ${label} par hai.`);
    } catch (err) {
      this.announce(`Speaker badal nahi paye: ${err.message}`);
    }
  }

  changeVolume(delta) {
    const audio = this.el('call-remote-audio');
    if (!audio) return;
    this.volume = Math.min(1, Math.max(0, Math.round((this.volume + delta) * 10) / 10));
    audio.volume = this.volume;
    this.announce(`Volume ${Math.round(this.volume * 100)} percent.`);
  }

  // ----------------------------------------------------------------- ending ---

  decline() {
    if (this.state !== 'incoming') return;
    void this.sendControl('decline', {});
    const name = this.getPeerName(this.peerId);
    this.finish('declined-by-me');
    this.announce(`Call declined. ${name} ko bat gaya.`);
  }

  end(reason = 'hangup', notifyPeer = false) {
    if (this.state === 'idle') return;
    if (notifyPeer) void this.sendControl('end', { reason });
    this.finish(reason);
  }

  /** Tears everything down. Safe to call at any time, from any state. */
  finish(reason, peerIdOverride = null) {
    const peerId = peerIdOverride || this.peerId;
    const wasActive = Boolean(this.connectedAt);
    const duration = this.connectedAt ? Date.now() - this.connectedAt : 0;

    this.ringer.stop();
    // A missed call has its own announcement; the end tone belongs to a call
    // that was answered or hung up.
    const endTones = new Set([
      'hangup',
      'declined',
      'declined-by-me',
      'connection-lost',
      'remote-hangup',
      'reset',
    ]);
    if (wasActive || endTones.has(reason)) {
      this.playSound('end_call');
    }
    for (const timer of ['ringTimer', 'connectTimer', 'failedTimer']) {
      if (this[timer]) clearTimeout(this[timer]);
      this[timer] = null;
    }
    this.stopDurationTimer();

    if (this.pc) {
      try {
        this.pc.getSenders().forEach((sender) => {
          try {
            sender.replaceTrack(null);
          } catch {
            /* ignore */
          }
        });
        this.pc.close();
      } catch {
        /* ignore */
      }
    }
    this.pc = null;

    for (const track of this.localStream?.getTracks() || []) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    this.localStream = null;
    this.remoteStream = null;
    this.pendingCandidates = [];
    this.iceBatch = [];
    this.clearIceBatch();
    this.remoteFingerprint = null;
    this.offerSdp = null;
    this.cameraOn = false;
    this.muted = false;
    this.connectedAt = null;
    this.startedAt = null;

    const audio = this.el('call-remote-audio');
    if (audio) audio.srcObject = null;
    const video = this.el('call-remote-video');
    if (video) {
      video.srcObject = null;
      video.hidden = true;
    }
    this.el('call-incoming').hidden = true;
    this.el('call-active').hidden = true;
    this.el('btn-call-mute')?.setAttribute('aria-pressed', 'false');
    this.el('btn-call-camera')?.setAttribute('aria-pressed', 'false');

    this.state = 'idle';
    this.callId = null;
    this.lastEndReason = reason;

    if (wasActive && reason !== 'declined' && reason !== 'missed' && reason !== 'no-answer') {
      this.setStatus(`Call ended. ${formatDuration(duration)}`);
      this.announce(`Call khatam. ${formatDuration(duration)}.`);
    } else {
      this.setStatus('Call ended');
    }
    this.showPanel(false);
    const back = this.el('composer');
    if (back) back.focus();
    this.peerId = peerId && wasActive ? peerId : null;
  }

  /** Sign-out or a peer switch: drop any call without announcements. */
  reset() {
    if (this.state !== 'idle') this.finish('reset');
    this.peerId = null;
    // A finished call must not leave the "start the audio" button behind.
    const unblock = this.el('btn-call-audio-unblock');
    if (unblock) unblock.hidden = true;
  }

  setState(next) {
    this.state = next;
  }
}
