/**
 * Message sounds.
 *
 * Two sounds matter in Phase 1: one when a message leaves, one when a message
 * arrives. For a blind user these are not decoration, they are the only signal
 * that something happened, so they play on the state change itself and never
 * depend on a visual element being visible.
 */
export class Sounds {
  constructor(basePath = 'sounds/') {
    this.basePath = basePath;
    this.enabled = true;
    this.cache = new Map();
  }

  setEnabled(enabled) {
    this.enabled = Boolean(enabled);
  }

  /** The call sounds, kept in one place so preload and unlock agree. */
  static CALL_SOUNDS = ['call_ring', 'answer_call', 'end_call', 'mute_audio', 'unmute_audio'];

  /**
   * Browsers only let sound start after the person has touched the page. This
   * runs once, from the first click or keypress anywhere: it wakes one shared
   * AudioContext and primes every call sound with a silent play, so the ring
   * that arrives ten minutes later is not the first sound the page ever tried.
   */
  unlock() {
    if (this.unlocked) return;
    this.unlocked = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (Ctx) {
        this.context = this.context || new Ctx();
        if (this.context.state === 'suspended') void this.context.resume();
      }
    } catch {
      /* an audio context is a bonus, never a requirement */
    }
    for (const name of Sounds.CALL_SOUNDS) {
      const audio = this.get(name);
      try {
        audio.volume = 0;
        const started = audio.play();
        const settle = () => {
          try {
            audio.pause();
            audio.currentTime = 0;
          } catch {
            /* nothing to undo */
          }
          audio.volume = 1;
        };
        if (started && typeof started.then === 'function') started.then(settle).catch(settle);
        else settle();
      } catch {
        audio.volume = 1;
      }
    }
  }

  /** One cached Audio per sound, so a repeat is instant. */
  get(name, { loop = false, volume = 1 } = {}) {
    let audio = this.cache.get(name);
    if (!audio) {
      audio = new Audio(`${this.basePath}${name}.mp3`);
      audio.preload = 'auto';
      this.cache.set(name, audio);
    }
    audio.loop = loop;
    audio.volume = volume;
    return audio;
  }

  /** Warms the browser cache so the first real play is not delayed. */
  preload(names = ['message_send', 'message_received', ...Sounds.CALL_SOUNDS]) {
    names.forEach((name) => {
      if (this.cache.has(name)) return;
      const audio = new Audio(`${this.basePath}${name}.mp3`);
      audio.preload = 'auto';
      this.cache.set(name, audio);
    });
  }

  play(name, { volume = 1 } = {}) {
    if (!this.enabled) return;
    try {
      const audio = this.get(name, { volume });
      audio.currentTime = 0;
      const result = audio.play();
      if (result && typeof result.catch === 'function') {
        // Autoplay can be refused before the first user gesture; the send sound
        // always follows a click, so this is only a first-load edge case.
        result.catch(() => undefined);
      }
    } catch {
      /* A missing sound file must never break sending or receiving. */
    }
  }
}
