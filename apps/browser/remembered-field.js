// apps/browser/remembered-field.js — a settings field whose value this browser remembers.

export class RememberedField {
  /**
   * `input` keeps its value in localStorage under `key`: restored once, saved on each change.
   * Storage may be refused (a private window, blocked site data): the value then holds for
   * this visit only.
   */
  constructor({ input, key }) {
    Object.assign(this, { input, key });
    try {
      input.value ||= localStorage.getItem(key) ?? '';
    } catch {
      // Not remembered; applies to this visit.
    }
    input.addEventListener('change', () => {
      try {
        localStorage.setItem(key, input.value.trim());
      } catch {
        // Not remembered.
      }
    });
  }

  /** The value as typed, trimmed. */
  get value() {
    return this.input.value.trim();
  }
}
