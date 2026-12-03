// apps/browser/storage-place-row.js — one storage place's row in the Storage view, the same for
// every kind of place, so this browser and each bucket read and work alike.
import { PageView } from './page-view.js';

export class StoragePlaceRow {
  /**
   * The parts every place has: a box saying whether it is used, its name, what it holds of
   * its amount (text and a meter), and its amount, as a slider on `scale` (StorageScale) and
   * as a typed number of GiB. `extras` are elements only its kind has (a bucket's read
   * budget; this browser's note and its "keep" button), shown below.
   *
   * `onUsedChange(used)` and `onAmountChange(amount)` (bytes, or "max") hear the person;
   * update() shows the state. `ids` gives some parts element ids (this browser's keep the
   * ids the rest of the page and its tests use).
   */
  constructor({ scale, onUsedChange, onAmountChange, extras = [], ids = {} }) {
    Object.assign(this, { scale, onUsedChange, onAmountChange });
    const make = (tag, properties = {}, part = null) => Object.assign(document.createElement(tag), properties, part && ids[part] ? { id: ids[part] } : {});
    this.used = make('input', { type: 'checkbox' }, 'used');
    this.name = make('strong');
    this.held = make('span', {}, 'held');
    this.meter = make('meter', { min: 0, max: 1, value: 0, title: 'How much of its amount is filled' }, 'meter');
    this.slider = make('input', { type: 'range', min: 0, max: scale.lastPosition, step: 1 }, 'slider');
    this.amount = make('input', { type: 'number', min: 0, step: 0.5, inputMode: 'decimal' }, 'amount');
    this.amount.style.width = '6em';
    this.amountText = make('span');
    this.detail = make('p', { className: 'stage-note' });

    // While a change is under way the box waits (disabled); the panel then shows the real state, done or not.
    this.used.addEventListener('change', async () => {
      this.used.disabled = true;
      try {
        await this.onUsedChange(this.used.checked);
      } finally {
        this.used.disabled = false;
      }
    });
    this.slider.addEventListener('input', () => this.onAmountChange(this.scale.amountAt(Number(this.slider.value))));
    this.amount.addEventListener('change', () => {
      const gibibytes = Number(this.amount.value);
      if (this.amount.value !== '' && gibibytes >= 0) this.onAmountChange(Math.round(gibibytes * 2 ** 30));
    });

    const heading = make('label', { className: 'choice' });
    heading.append(this.used, ' ', this.name);
    const amountLine = make('label');
    amountLine.append('Amount: ', this.amountText, this.slider, 'or type ', this.amount, ' GiB');
    this.element = make('li', { className: 'storage-place' });
    this.element.append(heading, this.held, this.meter, amountLine, this.detail, ...extras);
  }

  /**
   * Shows the place: `name`; `used`; `heldBytes` of `targetBytes` (null when not known, as
   * for a bucket not connected); `amount` as set (bytes or "max"; "max" reads as
   * `targetBytes`); and `detail`, a line about this place alone.
   */
  update({ name, used, heldBytes, targetBytes, amount, detail = '' }) {
    this.name.textContent = name;
    this.used.checked = used;
    const known = heldBytes !== null && targetBytes !== null;
    const percent = known && targetBytes ? ` (${Math.round(heldBytes / targetBytes * 100)}%)` : '';
    const over = known && heldBytes >= targetBytes && heldBytes > 0 ? '; at or past its amount, so nothing more is saved there' : '';
    this.held.textContent = known ? `${PageView.formatBytes(heldBytes)} held of ${PageView.formatBytes(targetBytes)}${percent}${over}` : '';
    this.meter.hidden = !known;
    this.meter.value = !known ? 0 : targetBytes ? Math.min(1, heldBytes / targetBytes) : Number(heldBytes > 0);
    // Not while the person is moving or typing it.
    if (document.activeElement !== this.slider) this.slider.value = String(this.scale.positionOf(amount));
    const bytes = amount === 'max' ? targetBytes : amount;
    if (document.activeElement !== this.amount && bytes !== null) this.amount.value = (bytes / 2 ** 30).toFixed(1);
    this.amountText.textContent = amount === 'max' ? 'all this browser allows ' : `${PageView.formatBytes(amount)} `;
    this.detail.textContent = detail;
    this.detail.hidden = !detail;
  }
}
