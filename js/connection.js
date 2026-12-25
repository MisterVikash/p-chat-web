import { DECRYPT_ERROR, DecryptError, openMessage, randomId, sealMessage } from './crypto.js';
import * as store from './storage.js';

const RECONNECT_DELAYS_MS = [1000, 2000, 4000, 8000, 16000, 30000];
const ACK_TIMEOUT_MS = 15000;
const OUTBOX_RETRY_MS = 20000;
const BUNDLE_TTL_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 25000;

/**
 * The live connection: one WebSocket, the outbox, the receipts and the crypto
 * calls that belong to them.
 *
 * Reliability rule from the protocol: the server stores no messages. A message
 * that was not acknowledged stays in the outbox here and is re-sent with the
 * same messageId, which the server treats as an idempotent retry.
 */
export class Messenger {
  constructor({ api, device, handlers }) {
    this.api = api;
    this.device = device;
    this.handlers = handlers || {};

    this.socket = null;
    this.state = 'offline';
    this.closedByUser = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.outboxTimer = null;
    this.lastPongAt = 0;

    this.pendingAcks = new Map(); // ref -> { resolve, timer }
    this.bundleCache = new Map(); // deviceId -> { bundle, at }
    this.outbox = new Map(); // baseId -> { peerId, payloads: [...], attempts }
    this.envelopeIndex = new Map(); // messageId -> baseId
    this.token = null;
  }

  // ------------------------------------------------------------- lifecycle ---

  setToken(token) {
    this.token = token;
  }

  wsUrl() {
    const base = String(this.api.baseUrl).replace(/^http/, 'ws');
    return `${base}/ws/v1/messaging?token=${encodeURIComponent(this.token)}`;
  }

  connect() {
    this.closedByUser = false;
    if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) return;

    this.setState('connecting');
    let socket;
    try {
      socket = new WebSocket(this.wsUrl());
    } catch (err) {
      this.setState('offline');
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;

    socket.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      this.lastPongAt = Date.now();
      this.setState('online');
      this.sendFrame({ action: 'HELLO', client: 'p-chat-web', protocolVersion: 1, capabilities: ['text'], ref: 'hello' });
      this.startHeartbeat();
      this.flushOutbox();
    });

    socket.addEventListener('message', (event) => {
      this.handleFrame(event.data);
    });

    socket.addEventListener('close', (event) => {
      this.stopHeartbeat();
      this.socket = null;
      if (this.closedByUser) {
        this.setState('offline');
        return;
      }
      // A server-side refusal is worth saying out loud; a dropped connection is
      // not, because the reconnect is automatic.
      if (event.code === 1008) {
        this.handlers.onFatal?.(event.reason || 'The server closed the connection');
        this.setState('offline');
        return;
      }
      this.setState('reconnecting');
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      // The close event that follows carries the detail; nothing to do here.
    });
  }

  disconnect() {
    this.closedByUser = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    if (this.outboxTimer) clearInterval(this.outboxTimer);
    this.outboxTimer = null;
    if (this.socket) {
      try {
        this.socket.close(1000, 'Client signed out');
      } catch {
        /* ignore */
      }
      this.socket = null;
    }
    this.setState('offline');
  }

  setState(next) {
    if (this.state === next) return;
    this.state = next;
    this.handlers.onState?.(next);
  }

  scheduleReconnect() {
    if (this.reconnectTimer || this.closedByUser) return;
    const base = RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)];
    const jitter = base * 0.2 * (Math.random() * 2 - 1);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, Math.max(500, base + jitter));
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.socket || this.socket.readyState !== 1) return;
      if (Date.now() - this.lastPongAt > HEARTBEAT_MS * 3) {
        // The socket looks open but nothing is coming back: treat it as dead.
        try {
          this.socket.close(4000, 'Heartbeat timeout');
        } catch {
          /* ignore */
        }
        return;
      }
      this.sendFrame({ action: 'PING' });
    }, HEARTBEAT_MS);
    if (!this.outboxTimer) {
      this.outboxTimer = setInterval(() => this.flushOutbox(), OUTBOX_RETRY_MS);
    }
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  // ---------------------------------------------------------------- frames ---

  sendFrame(frame) {
    if (!this.socket || this.socket.readyState !== 1) return false;
    try {
      this.socket.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }

  handleFrame(raw) {
    let frame;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    switch (frame.action) {
      case 'WELCOME':
        this.handlers.onWelcome?.(frame);
        break;
      case 'PONG':
        this.lastPongAt = Date.now();
        break;
      case 'SESSION_EXPIRING':
        this.handlers.onSessionExpiring?.();
        break;
      case 'DELIVERY_ACK': {
        const pending = this.pendingAcks.get(frame.ref);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAcks.delete(frame.ref);
          pending.resolve(frame);
        }
        this.applyAck(frame);
        break;
      }
      case 'CLIENT_RECEIPT':
        this.handleReceipt(frame);
        break;
      case 'ENVELOPE_DELIVERY':
        void this.handleIncoming(frame);
        break;
      case 'MESSAGE_EXPIRED': {
        // Nobody collected a message the server was holding, and it has now
        // been dropped. Say so instead of promising it will still arrive.
        const baseId = this.envelopeIndex.get(frame.messageId) || this.findBaseId(frame.messageId);
        if (baseId) {
          this.outbox.delete(baseId);
          this.handlers.onSent?.(baseId, 'expired');
        }
        break;
      }
      case 'ERROR':
        this.handlers.onError?.(frame);
        break;
      default:
        break;
    }
  }

  // --------------------------------------------------------------- sending ---

  async bundleFor(accountId, deviceId) {
    const cached = this.bundleCache.get(deviceId);
    if (cached && Date.now() - cached.at < BUNDLE_TTL_MS) return cached.bundle;
    const bundle = await this.api.bundle(accountId, deviceId);
    this.bundleCache.set(deviceId, { bundle, at: Date.now() });
    return bundle;
  }

  /**
   * Seals and queues one text message for every active device of the peer.
   * Returns the local message record the UI should show immediately.
   */
  async sendText(peerId, text, extra = {}) {
    const baseId = randomId();
    const sentAt = Date.now();

    const devicesResponse = await this.api.recipientDevices(peerId);
    const deviceIds = (devicesResponse && devicesResponse.deviceIds) || [];
    if (deviceIds.length === 0) {
      throw new Error('This person has no device online yet, so there is nowhere to send the message.');
    }

    const payloads = [];
    for (const deviceId of deviceIds) {
      const bundle = await this.bundleFor(peerId, deviceId);
      const sealed = await sealMessage({
        device: this.device,
        bundle,
        recipientAccountId: peerId,
        recipientDeviceId: deviceId,
        baseId,
        text,
        sentAt,
        media: extra.media,
      });
      payloads.push({
        deviceId,
        messageId: randomId(),
        payload: sealed.payload,
        iv: sealed.iv,
      });
    }

    const message = {
      baseId,
      peerId,
      direction: 'out',
      text,
      sentAt,
      state: 'sending',
      media: extra.media || null,
      envelopeIds: payloads.map((item) => item.messageId),
    };

    this.outbox.set(baseId, {
      peerId,
      payloads,
      attempts: 0,
      // Call control says "keep this for a minute at most": a ring that starts
      // hours later is worse than no ring at all.
      ttlSeconds: extra.ttlSeconds,
    });
    payloads.forEach((item) => this.envelopeIndex.set(item.messageId, baseId));
    this.flushOutbox();
    return message;
  }

  /** Sends every queued envelope that has not been acknowledged yet. */
  flushOutbox() {
    if (!this.socket || this.socket.readyState !== 1) return;
    for (const [baseId, entry] of this.outbox) {
      entry.payloads.forEach((item, index) => {
        if (item.acked) return;
        const ref = `env:${baseId}:${index}`;
        if (this.pendingAcks.has(ref)) return;
        const sent = this.sendFrame({
          action: 'SEND_ENVELOPE',
          messageId: item.messageId,
          recipientAccountId: entry.peerId,
          targetDeviceId: item.deviceId,
          ciphertextPayload: item.payload,
          ...(entry.ttlSeconds ? { ttlSeconds: entry.ttlSeconds } : {}),
          ivOrNonce: item.iv,
          ref,
        });
        if (!sent) return;
        const timer = setTimeout(() => {
          this.pendingAcks.delete(ref);
        }, ACK_TIMEOUT_MS);
        this.pendingAcks.set(ref, { resolve: () => undefined, timer });
      });
      entry.attempts += 1;
    }
  }

  applyAck(frame) {
    const baseId = this.envelopeIndex.get(frame.messageId);
    if (!baseId) return;
    const entry = this.outbox.get(baseId);
    if (!entry) return;

    const item = entry.payloads.find((payload) => payload.messageId === frame.messageId);
    if (!item) return;

    const status = frame.status;
    const effective = status === 'rejected' && frame.duplicate ? frame.originalStatus : status;

    if (effective === 'delivered_to_online' || effective === 'partial_delivery') {
      item.acked = true;
      this.handlers.onSent?.(baseId, 'sent');
    } else if (effective === 'queued_for_delivery') {
      // The server is holding the envelope now, so this device stops retrying.
      // It arrives the moment the other person opens the app.
      item.acked = true;
      this.handlers.onSent?.(baseId, 'queued');
    } else if (effective === 'recipient_offline') {
      // Keep it queued here: the server could not take it, so retry ourselves.
      this.handlers.onSent?.(baseId, 'waiting');
    } else if (status === 'rejected') {
      item.failed = true;
      this.handlers.onSent?.(baseId, 'failed', frame.reason);
    }

    if (entry.payloads.every((payload) => payload.acked)) {
      this.outbox.delete(baseId);
    } else if (entry.payloads.every((payload) => payload.acked || payload.failed)) {
      this.outbox.delete(baseId);
    }
  }

  handleReceipt(frame) {
    const baseId = this.envelopeIndex.get(frame.messageId) || this.findBaseId(frame.messageId);
    if (!baseId) return;
    if (frame.status === 'read') {
      this.handlers.onReceipt?.(baseId, 'read');
    } else {
      this.handlers.onReceipt?.(baseId, 'delivered');
    }
  }

  findBaseId(messageId) {
    const peers = store.getChatPeers(this.device.accountId);
    for (const peerId of peers) {
      const messages = store.getMessages(this.device.accountId, peerId);
      for (const message of messages) {
        if (message.direction === 'out' && (message.envelopeIds || []).includes(messageId)) {
          this.envelopeIndex.set(messageId, message.baseId);
          return message.baseId;
        }
      }
    }
    return null;
  }

  sendReceipt(messageId, senderAccountId, status) {
    this.sendFrame({
      action: 'CLIENT_RECEIPT',
      messageId,
      senderAccountId,
      status,
    });
  }

  // ------------------------------------------------------------- receiving ---

  async handleIncoming(frame) {
    const messageId = frame.messageId;
    const senderAccountId = frame.senderAccountId;
    const seen = store.addSeenId(this.device.accountId, messageId);

    const pinLookup = (deviceId, identityKey) => {
      if (identityKey) {
        store.setPin(this.device.accountId, deviceId, identityKey);
        return identityKey;
      }
      return store.getPin(this.device.accountId, deviceId);
    };

    let opened;
    try {
      opened = await openMessage({
        payload: frame.ciphertextPayload,
        device: this.device,
        pinLookup,
      });
    } catch (err) {
      // "Not for me" and "prekey not on this device" are normal when the peer
      // has more than one device: this device simply was not the addressee.
      if (err instanceof DecryptError && (err.code === DECRYPT_ERROR.NOT_FOR_ME || err.code === DECRYPT_ERROR.UNKNOWN_PREKEY)) {
        return;
      }
      this.handlers.onDecryptError?.(err);
      return;
    }

    // Tell the sender it arrived, then let the UI decide about "read".
    this.sendReceipt(messageId, senderAccountId, 'delivered');

    if (!seen) return; // a resend of something already stored

    this.handlers.onMessage?.({
      peerId: opened.header.from,
      senderDeviceId: opened.header.fromDevice,
      baseId: opened.header.id,
      messageId,
      text: opened.text,
      media: opened.media,
      sentAt: opened.sentAt,
    });
  }

  markRead(peerId, messageIds) {
    messageIds.forEach((messageId) => this.sendReceipt(messageId, peerId, 'read'));
  }
}
