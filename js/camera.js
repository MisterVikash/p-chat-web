/**
 * P-Chat camera: a live preview, a photo, and a held-down video message.
 *
 * Why this file exists. The phone's own camera app opens through a file input,
 * which is one dialog too many and takes the choice of camera away from the
 * user. Here the page holds the camera itself: a preview element the user can
 * point, a switch between the front and back camera, and one button that takes
 * the photo. The same stream feeds the held-down video message.
 *
 * Everything stays on the device until the caller encrypts it: this module
 * hands back a Blob and nothing else. No frame is uploaded, analysed or stored
 * here, and there is no model to download.
 *
 * Accessibility is the point, not a coating: the caller announces every state
 * change through its own live region, the preview is muted so a screen reader
 * is never fighting the microphone, and every control is a plain button.
 */

/** Phones get the back camera for documents; desktops just get a camera. */
export function defaultFacingMode() {
  const isPhone = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  return isPhone ? 'environment' : 'user';
}

export function cameraSupported() {
  return Boolean(
    typeof navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function' &&
      typeof window.MediaRecorder !== 'undefined',
  );
}

function videoConstraints(facingMode) {
  return {
    audio: true,
    video: {
      facingMode: { ideal: facingMode },
      width: { ideal: 1280 },
      height: { ideal: 720 },
    },
  };
}

function pickVideoMimeType() {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported) return '';
  const candidates = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm',
    'video/mp4',
  ];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || '';
}

/**
 * Owns one camera stream at a time, so the preview and the video recorder can
 * never fight over the same device (which is what makes a phone camera fail
 * with "could not start video source").
 */
export class Camera {
  constructor() {
    this.stream = null;
    this.facingMode = defaultFacingMode();
    this.previewElement = null;
  }

  get isOpen() {
    return Boolean(this.stream);
  }

  async open(previewElement, { facingMode } = {}) {
    this.close();
    if (facingMode) this.facingMode = facingMode;
    this.previewElement = previewElement || null;

    this.stream = await navigator.mediaDevices.getUserMedia(videoConstraints(this.facingMode));
    if (this.previewElement) {
      this.previewElement.srcObject = this.stream;
      // The preview is muted: the microphone belongs to the recording, and a
      // screen reader should not hear the room twice.
      this.previewElement.muted = true;
      try {
        await this.previewElement.play();
      } catch {
        // Autoplay can be refused; the stream still works for capture.
      }
    }
    return this.stream;
  }

  /** Flips between the front and back camera and reports which one is live. */
  async flip() {
    const next = this.facingMode === 'environment' ? 'user' : 'environment';
    await this.open(this.previewElement, { facingMode: next });
    return next;
  }

  facingLabel() {
    return this.facingMode === 'environment' ? 'back camera' : 'front camera';
  }

  /** Takes one still from the live preview and returns it as a JPEG blob. */
  async takePhoto() {
    if (!this.stream) throw new Error('The camera is not open');
    const video = this.previewElement;
    if (!video || !video.videoWidth) throw new Error('The camera has not started yet');

    const width = video.videoWidth;
    const height = video.videoHeight;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('This browser cannot capture a photo');
    context.drawImage(video, 0, 0, width, height);

    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (result) => (result ? resolve(result) : reject(new Error('The photo could not be encoded'))),
        'image/jpeg',
        0.9,
      );
    });
    return { blob, width, height };
  }

  /** Starts a video recording on the camera that is already open. */
  startVideoRecording({ maxMs = 60_000, onAutoStop } = {}) {
    if (!this.stream) throw new Error('The camera is not open');
    const mimeType = pickVideoMimeType();
    const recorder = new MediaRecorder(this.stream, mimeType ? { mimeType } : undefined);
    const chunks = [];
    const startedAt = Date.now();
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    recorder.start(1000);

    const stopTimer = setTimeout(() => {
      if (typeof onAutoStop === 'function') onAutoStop();
    }, maxMs);

    const stop = () =>
      new Promise((resolve) => {
        clearTimeout(stopTimer);
        if (recorder.state === 'inactive') {
          resolve({ blob: new Blob(chunks, { type: mimeType || 'video/webm' }), durationMs: Date.now() - startedAt });
          return;
        }
        recorder.onstop = () => {
          const type = mimeType || 'video/webm';
          resolve({ blob: new Blob(chunks, { type }), durationMs: Date.now() - startedAt });
        };
        recorder.stop();
      });

    return { stop, startedAt, mimeType };
  }

  close() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
    }
    this.stream = null;
    if (this.previewElement) {
      this.previewElement.srcObject = null;
    }
  }
}
