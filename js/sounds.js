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

  /** Warms the browser cache so the first real play is not delayed. */
  preload(names = ['message_send', 'message_received']) {
    names.forEach((name) => {
      if (this.cache.has(name)) return;
      const audio = new Audio(`${this.basePath}${name}.mp3`);
      audio.preload = 'auto';
      this.cache.set(name, audio);
    });
  }

  play(name) {
    if (!this.enabled) return;
    try {
      let audio = this.cache.get(name);
      if (!audio) {
        audio = new Audio(`${this.basePath}${name}.mp3`);
        this.cache.set(name, audio);
      }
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
