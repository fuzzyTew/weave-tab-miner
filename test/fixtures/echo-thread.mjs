// test/fixtures/echo-thread.mjs — a Web Worker module for tests, run through NodeWebWorker: answers
// each message with itself, and with the byte length of any buffer it was sent.
class EchoThread {
  static start() {
    self.onmessage = ({ data }) => self.postMessage({ echoed: data, bytes: data.buffer?.byteLength ?? null });
  }
}

EchoThread.start();
