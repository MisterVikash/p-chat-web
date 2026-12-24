/**
 * Voice and video messages for the web client.
 *
 * The encryption rule is the same one the text messages follow, extended to
 * bytes: the server must never be able to listen to a voice note or watch a
 * video. So the file is sealed on this device before it leaves:
 *
 *   1. A random 256-bit content key is made for this one file.
 *   2. The whole blob is encrypted with AES-256-GCM under that key, with a
 *      random 96-bit IV. The GCM tag makes tampering detectable.
 *   3. Only the ciphertext is uploaded. The key and IV travel inside the
 *      message envelope, which is already end-to-end encrypted to the
 *      recipient's device, so the server sees neither.
 *   4. The recipient downloads the ciphertext and decrypts it here.
 *
 * What this does not protect: the server still learns that an account sent a
 * blob of a certain size to certain accounts at a certain time. Size and timing
 * are metadata, not content.
 *
 * Recording and screen readers. TalkBack speaks when the screen changes, and
 * whatever the speaker plays goes into the microphone. This module therefore
 * keeps the app silent while the microphone is open: start and stop are marked
 * with short tones, the recorder waits 350 ms after the start tone before it
 * begins capturing (so the tone itself is not recorded), the stop tone plays
 * only after capture has ended, and nothing is announced in the live region
 * until the recording is over. That removes the app's own speech from the
 * recording. Speech from the screen reader itself cannot be removed by a web
 * page; the recorder panel says so, once, in plain words.
 */

import { fromBase64, toBase64 } from './crypto.js';

/** Kept in step with the server (see /api/v1/meta -> limits.media). */
export const MEDIA_LIMITS = {
  voice: 8 * 1024 * 1024,
  video: 20 * 1024 * 1024,
  file: 20 * 1024 * 1024,
};

/** Rough upload speed used for the time warning, in bits per second. */
const ASSUMED_UPLOAD_BPS = 1_000_000;

const textEncoder = new TextEncoder();

// ------------------------------------------------------------- formatting ---

export function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} bytes`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

/** Spoken duration: "4 seconds", "1 minute 20 seconds". */
export function formatDuration(ms) {
  const totalSeconds = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  if (totalSeconds < 60) return `${totalSeconds} second${totalSeconds === 1 ? '' : 's'}`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  const minuteText = `${minutes} minute${minutes === 1 ? '' : 's'}`;
  if (seconds === 0) return minuteText;
  return `${minuteText} ${seconds} second${seconds === 1 ? '' : 's'}`;
}

/** How long the upload will take on a slow mobile connection, in words. */
export function estimateUploadSeconds(bytes) {
  return Math.max(1, Math.round((Number(bytes) * 8) / ASSUMED_UPLOAD_BPS));
}

export function uploadTimeWarning(bytes) {
  const seconds = estimateUploadSeconds(bytes);
  if (seconds < 60) return `about ${seconds} second${seconds === 1 ? '' : 's'}`;
  const minutes = Math.round(seconds / 60);
  return `about ${minutes} minute${minutes === 1 ? '' : 's'}`;
}

// ----------------------------------------------------------------- crypto ---

/**
 * Seals one blob. Returns the ciphertext to upload plus the key material that
 * belongs inside the encrypted envelope.
 */
export async function sealBlob(bytes) {
  const key = crypto.getRandomValues(new Uint8Array(32));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, cryptoKey, bytes),
  );
  return {
    ciphertext,
    mediaKey: toBase64(key),
    mediaIv: toBase64(iv),
  };
}

/** Opens a downloaded blob back into something a player can use. */
export async function openBlob(ciphertext, mediaKey, mediaIv, mimeType) {
  const key = await crypto.subtle.importKey('raw', fromBase64(mediaKey), 'AES-GCM', false, [
    'decrypt',
  ]);
  const plaintext = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(mediaIv) },
    key,
    ciphertext,
  );
  return new Blob([plaintext], { type: mimeType || 'application/octet-stream' });
}

// ------------------------------------------------------------ transport ---

/**
 * Uploads one sealed blob with progress. XHR is used instead of fetch because
 * only XHR reports upload progress in every browser.
 */
export function uploadMedia({ serverUrl, token, kind, recipients, ciphertext, onProgress, onStart }) {
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    // The caller gets the request so it can cancel it. On a metered connection
    // (Vikash has 2.5 GB a day) being unable to stop a 20 MB upload is a real
    // problem, not a nicety.
    if (typeof onStart === 'function') onStart(request);
    request.open('POST', `${String(serverUrl).replace(/\/+$/, '')}/api/v1/media`);
    request.setRequestHeader('authorization', `Bearer ${token}`);
    request.setRequestHeader('content-type', 'application/octet-stream');
    request.setRequestHeader('x-media-kind', kind);
    request.setRequestHeader('x-media-recipients', recipients.join(','));
    request.responseType = 'text';

    if (typeof onProgress === 'function') {
      request.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
      };
    }

    request.onload = () => {
      let data = null;
      try {
        data = request.response ? JSON.parse(request.response) : null;
      } catch {
        data = null;
      }
      if (request.status >= 200 && request.status < 300 && data && data.mediaId) {
        resolve(data);
        return;
      }
      const message =
        (data && data.message) ||
        (request.status === 0
          ? 'The server could not be reached.'
          : `Upload failed (${request.status}).`);
      const error = new Error(message);
      error.code = (data && data.code) || `HTTP_${request.status}`;
      error.status = request.status;
      reject(error);
    };
    request.onabort = () => {
      const error = new Error('cancelled');
      error.code = 'CANCELLED';
      reject(error);
    };
    request.onerror = () => reject(new Error('The upload was interrupted. Check the connection.'));
    request.ontimeout = () => reject(new Error('The upload timed out.'));

    request.send(ciphertext);
  });
}

/** Downloads a sealed blob. Returns the ciphertext bytes. */
export async function downloadMedia({ serverUrl, token, mediaId }) {
  const response = await fetch(
    `${String(serverUrl).replace(/\/+$/, '')}/api/v1/media/${encodeURIComponent(mediaId)}`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  if (!response.ok) {
    let message = `Could not download the message (${response.status}).`;
    if (response.status === 404) {
      message = 'That voice or video message has expired and is no longer on the server.';
    }
    throw new Error(message);
  }
  return new Uint8Array(await response.arrayBuffer());
}

// ------------------------------------------------------------- recording ---

/** The best container this browser will record, most preferred first. */
export function pickAudioMimeType() {
  const candidates = [
    'audio/webm;codecs=opus',
    'audio/webm',
    'audio/ogg;codecs=opus',
    'audio/mp4',
  ];
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

export function recordingSupported() {
  return Boolean(
    navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      typeof MediaRecorder !== 'undefined',
  );
}

/** A short tone, used instead of speech so nothing is recorded. */
export function playTone({ frequency = 880, durationMs = 120, gain = 0.08 } = {}) {
  try {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) return;
    const context = new AudioContextClass();
    const oscillator = context.createOscillator();
    const volume = context.createGain();
    oscillator.frequency.value = frequency;
    oscillator.type = 'sine';
    volume.gain.value = gain;
    oscillator.connect(volume);
    volume.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + durationMs / 1000);
    oscillator.onended = () => {
      // Closing frees the audio hardware; ignore a refusal on a locked context.
      context.close?.().catch(() => {});
    };
  } catch {
    // A silent device is not a failure: the recorder still works.
  }
}

/**
 * Records one voice message.
 *
 * The caller drives the UI. This class only owns the microphone, the
 * MediaRecorder and the start/stop timing that keeps the tones out of the file.
 */
export class VoiceRecorder {
  constructor({ startDelayMs = 350 } = {}) {
    this.startDelayMs = startDelayMs;
    this.stream = null;
    this.recorder = null;
    this.chunks = [];
    this.startedAt = 0;
    this.stoppedAt = 0;
    this.mimeType = '';
    this.startTimer = null;
    this.discarded = false;
  }

  get isRecording() {
    return Boolean(this.recorder && this.recorder.state === 'recording');
  }

  /**
   * Opens the microphone, plays the start tone, then begins capturing.
   * Resolves once capture has actually started.
   */
  async start({ onAutoStop } = {}) {
    if (this.isRecording) return;
    const mimeType = pickAudioMimeType();
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1,
      },
    });

    this.mimeType = mimeType;
    this.chunks = [];
    this.discarded = false;

    // The tone is played before the recorder exists, and capture starts after a
    // short delay, so the tone is never in the file.
    playTone({ frequency: 880, durationMs: 90 });
    if (navigator.vibrate) navigator.vibrate(30);

    await new Promise((resolve) => {
      this.startTimer = setTimeout(resolve, this.startDelayMs);
    });

    const options = mimeType ? { mimeType } : undefined;
    this.recorder = new MediaRecorder(this.stream, options);
    this.recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data);
    };
    this.recorder.start(1000);
    this.startedAt = Date.now();

    // A hard ceiling well inside the server's limit: at 32 kbps Opus, 8 MB is
    // about 33 minutes. Nobody needs a longer voice note, and stopping early
    // means the file always fits.
    const maxMs = 10 * 60 * 1000;
    this.autoStopTimer = setTimeout(() => {
      if (typeof onAutoStop === 'function') onAutoStop();
    }, maxMs);
  }

  /** Ends capture. The stop tone plays only after the recorder has stopped. */
  async stop() {
    if (!this.recorder) return null;
    if (this.autoStopTimer) clearTimeout(this.autoStopTimer);

    const recorder = this.recorder;
    await new Promise((resolve) => {
      recorder.onstop = () => resolve();
      if (recorder.state !== 'inactive') recorder.stop();
      else resolve();
    });
    this.stoppedAt = Date.now();
    this.releaseStream();
    playTone({ frequency: 660, durationMs: 90 });

    if (this.discarded) return null;

    const type = this.mimeType || 'audio/webm';
    const blob = new Blob(this.chunks, { type });
    const durationMs = Math.max(0, this.stoppedAt - this.startedAt);
    this.recorder = null;
    this.chunks = [];
    return { blob, mimeType: type, durationMs };
  }

  /** Stops and throws the audio away. */
  async cancel() {
    this.discarded = true;
    if (this.startTimer) clearTimeout(this.startTimer);
    if (this.autoStopTimer) clearTimeout(this.autoStopTimer);
    if (this.recorder) {
      try {
        await this.stop();
      } catch {
        // Nothing to recover; the stream is released below either way.
      }
    }
    this.releaseStream();
    this.recorder = null;
    this.chunks = [];
  }

  releaseStream() {
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) track.stop();
    this.stream = null;
  }
}

// ---------------------------------------------------------------- video ---

/** Reads the first frames of a video so a duration can be shown before sending. */
export function readVideoDuration(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const video = document.createElement('video');
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(value);
    };
    video.preload = 'metadata';
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration * 1000 : null);
    video.onerror = () => finish(null);
    // Some browsers never fire loadedmetadata for a broken file.
    setTimeout(() => finish(null), 4000);
    video.src = url;
  });
}

export function mediaErrorMessage(err, kind) {
  const detail = err && err.message ? err.message : 'unknown error';
  const noun = kind === 'video' ? 'video message' : kind === 'file' ? 'file' : 'voice message';
  return `The ${noun} was not sent: ${detail}`;
}

export { textEncoder };
