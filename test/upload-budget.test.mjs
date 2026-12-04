// test/upload-budget.test.mjs — UploadBudget keeps a device's uploads under a cap that
// survives a reload (a new budget over the same storage); by default for ever, and with a
// window, only recent uploads count. Run: node test/upload-budget.test.mjs
import { MemoryStorage } from '../src/blocks/signing-guard.js';
import { UploadBudget } from '../src/wallet/bundle.js';
import { TestCase } from './test-case.mjs';

class UploadBudgetTest extends TestCase {
  static refusal(budget, bytes) {
    try {
      budget.spend(bytes);
      return null;
    } catch (error) {
      return error.message;
    }
  }

  async run() {
    const storage = new MemoryStorage();
    let clock = 0;
    new UploadBudget({ storage, bytesAllowed: 1000, now: () => clock }).spend(600);
    const reopened = new UploadBudget({ storage, bytesAllowed: 1000, now: () => clock });
    this.report('bytes spent before a reload still count, and an upload past the cap is refused', /upload budget/.test(UploadBudgetTest.refusal(reopened, 500) ?? '') && reopened.remaining() === 400);
    clock += 365 * 86_400_000;
    this.report('by default they count for ever', reopened.remaining() === 400);
    const rolling = new UploadBudget({ storage, bytesAllowed: 1000, windowMs: 86_400_000, now: () => clock });
    this.report('with a window, only recent uploads count', rolling.remaining() === 1000);
    this.finish();
  }
}

await new UploadBudgetTest().run();
