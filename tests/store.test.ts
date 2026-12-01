import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Connection } from '../src/core/index.js';
import { recordStorage } from '../src/instance/store.js';
import { MemoryStore } from './helpers.js';

// only the fields the store's second key reads
const record = (id: string, localId: string) => ({ id, local: { id: localId } }) as Connection;

const ids = (connections: Connection[]) => connections.map((c) => c.id);

test('the instance store keeps each connection under its local id', async () => {
  const store = new MemoryStore(),
    storage = recordStorage(store);

  await storage.transaction(async (tx) => {
    await tx.put('connections', 'c1', record('c1', 'site:a/1'));
    await tx.put('connections', 'c2', record('c2', 'site:a/1'));
    // a local id that begins with another must not be listed with it
    await tx.put('connections', 'c3', record('c3', 'site:a/1/2'));
  });

  assert.deepEqual(ids(await storage.read((tx) => tx.listConnections('site:a/1'))), ['c1', 'c2']);

  // the key moves with a changed local id and goes with the record
  await storage.transaction(async (tx) => {
    await tx.put('connections', 'c1', record('c1', 'other'));
    await tx.delete('connections', 'c2');
  });

  await storage.read(async (tx) => {
    assert.deepEqual(ids(await tx.listConnections('site:a/1')), []);
    assert.deepEqual(ids(await tx.listConnections('other')), ['c1']);
    assert.deepEqual(ids(await tx.listConnections('site:a/1/2')), ['c3']);
  });

  assert.deepEqual(
    (await store.list('verily/connection-local/')).map(([key]) => key),
    ['verily/connection-local/"other"/c1', 'verily/connection-local/"site:a/1/2"/c3'],
  );
});

test('a store written before the second key gets its keys on first use', async () => {
  const store = new MemoryStore();

  await store.put('verily/connections/old', record('old', 'alice'));
  // a lone surrogate, which encodeURIComponent cannot encode
  await store.put('verily/connections/odd', record('odd', '\ud800'));

  const storage = recordStorage(store);

  assert.deepEqual(ids(await storage.read((tx) => tx.listConnections('alice'))), ['old']);
  assert.deepEqual(ids(await storage.read((tx) => tx.listConnections('\ud800'))), ['odd']);
  assert.equal(await store.get('verily/indexed/connection-local'), true);
});
