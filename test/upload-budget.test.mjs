// test/upload-budget.test.mjs — UploadBudget keeps a device's uploads under a daily cap that
// survives a reload (a new budget over the same storage), and frees bytes a day later.
// Run: node test/upload-budget.test.mjs
import { MemoryStorage } from '../src/blocks/signing-guard.js';
import { UploadBudget } from '../src/wallet/bundle.js';
import { TestCase } from './test-case.mjs';

class UploadBudgetTest extends TestCase {
  async run() {
    const storage = new MemoryStorage();
    let clock = 0;
    const budget = new UploadBudget({ storage, bytesPerDay: 1000, now: () => clock });
    budget.spend(600);
    const reopened = new UploadBudget({ storage, bytesPerDay: 1000, now: () => clock });
    const refused = (() => { try { reopened.spend(500); return null; } catch (error) { return error.message; } })();
    this.report('bytes spent before a reload still count, and an upload past the cap is refused', /upload budget/.test(refused ?? '') && reopened.remaining() === 400);
    clock += 86_400_000;
    reopened.spend(900);
    this.report('a day later the bytes are free again', reopened.remaining() === 100);
    this.finish();
  }
}

await new UploadBudgetTest().run();
