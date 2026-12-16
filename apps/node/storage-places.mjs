// apps/node/storage-places.mjs — the storage places a Node command names with --store: folders
// (FileChunkStore) and S3-compatible buckets (S3ChunkStore), each with its own target and read
// budget, for a ChunkStoreSet (the page builds its places from its own settings the same way).
import { S3ChunkStore } from '../../src/storage/s3-chunk-store.js';
import { S3Client } from '../../src/storage/s3-client.js';
import { StoragePlace } from '../../src/storage/storage-place.js';
import { FileChunkStore } from './file-chunk-store.mjs';

export class NodeStoragePlaces {
  /**
   * The storage place a --store names (StoragePlace.parse): a folder (FileChunkStore) or
   * s3://bucket/prefix (S3ChunkStore, its key from the environment), with its target and
   * read budget; `readBudget` is --read-budget, for places that set none ("free" for a
   * bucket, "unlimited" for a folder, when that is not given either). `packParts`: batches
   * per pack object in a bucket (S3ChunkStore; 1 keeps one object a batch).
   */
  static placeFor(spec, { readBudget = null, packParts = 1, log, environment = process.env }) {
    const { location, targetBytes, readBudget: ownBudget, endpoint, region, writerId } = StoragePlace.parse(spec);
    const s3 = /^s3:\/\/([^/]+)\/?(.*)$/.exec(location);
    if (!s3) {
      if (endpoint || region || writerId) throw new Error(`a folder takes no &endpoint=, &region= or &writer= (in ${spec})`);
      return new StoragePlace({ name: location, kind: 'folder', store: new FileChunkStore({ directory: location, log }), targetBytes, readBudget: ownBudget ?? readBudget ?? 'unlimited' });
    }
    const settings = { endpoint: endpoint ?? environment.WEAVE_S3_ENDPOINT, region: region ?? environment.WEAVE_S3_REGION ?? (environment.WEAVE_S3_ENDPOINT || endpoint ? S3Client.regionOf(endpoint ?? environment.WEAVE_S3_ENDPOINT) : undefined), accessKeyId: environment.AWS_ACCESS_KEY_ID, secretAccessKey: environment.AWS_SECRET_ACCESS_KEY };
    const missing = Object.entries({ WEAVE_S3_ENDPOINT: settings.endpoint, WEAVE_S3_REGION: settings.region, AWS_ACCESS_KEY_ID: settings.accessKeyId, AWS_SECRET_ACCESS_KEY: settings.secretAccessKey }).filter(([, value]) => !value).map(([name]) => name);
    if (missing.length) throw new Error(`an s3:// store needs ${missing.join(', ')} in the environment (or &endpoint= and &region= in the store for those two)`);
    const client = new S3Client({ ...settings, bucket: s3[1] });
    return new StoragePlace({ name: location, kind: 's3', store: new S3ChunkStore({ client, prefix: s3[2] ?? '', writerId: writerId ?? 'main', packParts, log }), targetBytes, readBudget: ownBudget ?? readBudget ?? 'free' });
  }

}
