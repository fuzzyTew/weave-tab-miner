// test/threshold-fixtures.mjs — the vendored cggmp24 build, the threshold key fixtures and
// three parties over memory, shared by the fast and slow threshold tests.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { DoubleSigningGuard } from '../src/blocks/signing-guard.js';
import { MemoryStorage } from '../src/core/memory-storage.js';
import { ThresholdBlockParty } from '../src/network/threshold-block-party.js';
import { Cggmp24Engine } from '../src/threshold/cggmp24-engine.js';
import { PresignatureStore } from '../src/threshold/presignature-store.js';
import { MemoryTransportHub } from '../src/threshold/transports.js';

export class ThresholdFixtures {
  /** Where the build and fixtures are, and parties made from them. */
  static BUILD = new URL('../vendor/threshold-cggmp24/', import.meta.url);
  static SHARES = new URL('./fixtures/threshold-shares.json', import.meta.url);
  static PRESIGNATURES = new URL('./fixtures/threshold-presignatures.json', import.meta.url);

  static buildPresent() {
    return existsSync(new URL('threshold-cggmp24_bg.wasm', ThresholdFixtures.BUILD));
  }

  static async engine() {
    const glue = await import(new URL('threshold-cggmp24.js', ThresholdFixtures.BUILD));
    return Cggmp24Engine.fromModule(glue, readFileSync(new URL('threshold-cggmp24_bg.wasm', ThresholdFixtures.BUILD)));
  }

  static read(url) {
    return JSON.parse(readFileSync(url, 'utf8'));
  }

  /** The localnet fixture's `index`th block's unsigned child (the first by default), or null without the fixtures. */
  static child(fixtures, index = 0) {
    if (!existsSync(fixtures)) return null;
    return JSON.parse(readFileSync(`${fixtures}/${readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[index]}`, 'utf8')).child;
  }

  /** The parent saved with that child ({ block, ... }), or null. */
  static parentOfChild(fixtures) {
    if (!existsSync(fixtures)) return null;
    return JSON.parse(readFileSync(`${fixtures}/${readdirSync(fixtures).filter((file) => file.startsWith('block_')).sort()[0]}`, 'utf8')).parent;
  }

  /**
   * Three ThresholdBlockParty objects over memory, each with its own guard and store;
   * `onRun(runIdHex, position, transport)` may watch each protocol run's transport.
   * `problemWith` is every party's block check: by default none, as among one person's
   * devices, since these tests are about signing, not about checking solutions.
   */
  static parties({ engine, shares, timeoutMs, onRun = () => {}, problemWith = () => null }) {
    const requestHub = new MemoryTransportHub();
    const runHubs = new Map(); // run id (hex) -> MemoryTransportHub
    const transportFor = (runIdHex, position) => {
      if (!runHubs.has(runIdHex)) runHubs.set(runIdHex, new MemoryTransportHub());
      const transport = runHubs.get(runIdHex).connect(position);
      onRun(runIdHex, position, transport);
      return transport;
    };
    return shares.map((keyShare, partyIndex) => new ThresholdBlockParty({
      engine, keyShare, partyIndex, requests: requestHub.connect(partyIndex), transportFor, timeoutMs, problemWith,
      presignDutyCycle: 1, // tests run presigning flat out; the pacing has its own test
      guard: new DoubleSigningGuard({ storage: new MemoryStorage() }),
      presignatures: new PresignatureStore({ storage: new MemoryStorage(), keyName: `test.${partyIndex}` }),
    }));
  }
}
