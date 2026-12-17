// test/chunk-answer.test.mjs — ChunkAnswer reads GET /chunk's JSON and GET /chunk2's binary
// into the same shape, writes the binary as nodes do (ar_serialize:poa_map_to_binary), and
// refuses a binary answer that is cut short or runs long.
// Run: node test/chunk-answer.test.mjs
import { ChunkAnswer } from '../src/blocks/chunk-answer.js';
import { Bytes } from '../src/core/bytes.js';
import { ArweaveGateway } from '../src/network/gateway.js';
import { TestCase } from './test-case.mjs';

class ChunkAnswerTest extends TestCase {
  async run() {
    const chunk = Uint8Array.from({ length: 262144 }, (_, index) => index % 253);
    const txPath = Uint8Array.from({ length: 96 }, (_, index) => index);
    const dataPath = Uint8Array.from({ length: 160 }, (_, index) => 255 - index);
    const packing = 'replica_2_9_wYnRY0GUYWkoisS45Djguy5DZ5Xt3z1bE0KDPnq66c4';
    const fromJson = ChunkAnswer.fromJson({ chunk: Bytes.toBase64Url(chunk), tx_path: Bytes.toBase64Url(txPath), data_path: Bytes.toBase64Url(dataPath), packing, absolute_end_offset: '123456789' });
    const binary = fromJson.toBinary();
    const fromBinary = ChunkAnswer.fromBinary(binary);
    const same = (left, right) => Bytes.equal(left.chunk, right.chunk) && Bytes.equal(left.txPath, right.txPath) && Bytes.equal(left.dataPath, right.dataPath) && left.packing === right.packing;
    this.report('JSON and binary read into the same chunk, proofs and packing', same(fromJson, fromBinary));
    this.report('JSON keeps the absolute end offset; binary has none to give', fromJson.absoluteEndOffset === 123456789n && fromBinary.absoluteEndOffset === null);
    // The layout nodes write: 3-byte big-endian lengths, then 1 byte for the packing's.
    this.report('the encoding is length-prefixed as nodes write it', binary.length === 3 + chunk.length + 3 + txPath.length + 3 + dataPath.length + 1 + packing.length
      && binary[0] === 0x04 && binary[1] === 0x00 && binary[2] === 0x00 && binary[3 + chunk.length + 2] === 96, `${binary.length} bytes`);
    this.report('binary is about three quarters of the JSON', binary.length / JSON.stringify({ chunk: Bytes.toBase64Url(chunk) }).length < 0.76);
    const short = (() => { try { ChunkAnswer.fromBinary(binary.subarray(0, 1000)); return 'read'; } catch (error) { return error.message; } })();
    const long = (() => { try { ChunkAnswer.fromBinary(Bytes.concat(binary, new Uint8Array(2))); return 'read'; } catch (error) { return error.message; } })();
    this.report('a cut-short answer is refused, saying where', /chunk claims 262144 bytes, past its end/.test(short), short);
    this.report('extra bytes after the packing are refused', /2 bytes after its packing/.test(long), long);
    const unproven = ChunkAnswer.fromBinary(new ChunkAnswer({ chunk, txPath: null, dataPath: null, packing: 'unpacked' }).toBinary());
    this.report('empty proofs read as none, as JSON\'s missing ones do', unproven.txPath === null && unproven.dataPath === null && ChunkAnswer.fromJson({ chunk: '' }).txPath === null);

    // ArweaveGateway.chunk asks a node for /chunk2 and a gateway for /chunk, and reads each in its own encoding.
    const asked = [];
    const served = new ChunkAnswer({ chunk, txPath, dataPath, packing });
    const fetchImpl = async (url) => {
      asked.push(url);
      const binary = new URL(url).pathname.startsWith('/chunk2/');
      if (url.startsWith('http://10.0.0.1:1984')) return new Response(null, { status: 503 }); // the node is busy: the gateway answers next
      return binary ? new Response(served.toBinary()) : new Response(JSON.stringify({ chunk: Bytes.toBase64Url(chunk), tx_path: Bytes.toBase64Url(txPath), data_path: Bytes.toBase64Url(dataPath), packing }));
    };
    const gateway = new ArweaveGateway({ gatewayUrls: ['https://gateway.example'], fetchImpl, learnHoldings: false });
    gateway.preferPeers(['http://10.0.0.2:1984']);
    const fromNode = await gateway.chunk(262144n);
    this.report('a node is asked for /chunk2, and its binary answer read', asked[0] === 'http://10.0.0.2:1984/chunk2/262144' && same(fromNode, served) && fromNode.servedBy === 'http://10.0.0.2:1984', asked.join(' '));
    const viaGateway = new ArweaveGateway({ gatewayUrls: ['https://gateway.example'], fetchImpl, learnHoldings: false });
    viaGateway.preferPeers(['http://10.0.0.1:1984']);
    asked.length = 0;
    const fromGateway = await viaGateway.chunk(262144n);
    this.report('a gateway is asked for /chunk, and its JSON read', asked.includes('https://gateway.example/chunk/262144') && asked.includes('http://10.0.0.1:1984/chunk2/262144') && same(fromGateway, served), asked.join(' '));
    this.finish();
  }
}

await new ChunkAnswerTest().run();
