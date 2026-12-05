// test/fixtures/echo-thread.mjs — a NodeWebWorker script for tests: answers each message with
// itself and its workerData, through the Web Worker face that NodeWebWorker.installSelf gives.
import { parentPort, workerData } from 'node:worker_threads';
import { NodeWebWorker } from '../../apps/node/node-web-worker.mjs';

class EchoThread {
  static start() {
    NodeWebWorker.installSelf(parentPort);
    self.onmessage = ({ data }) => self.postMessage({ echoed: data, workerData });
  }
}

EchoThread.start();
