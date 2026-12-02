import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool, PostgresStorage } from '../src/postgres/index.js';
import { PostgresStore } from '../src/instance/postgres.js';
import { allow } from '../src/instance/limits.js';
import { VerilyService } from '../src/server/service.js';
import type { LocalAccount } from '../src/core/index.js';
import { alice, bob, fakeProvider } from './helpers.js';

test(
  'real Postgres: rollback, namespace isolation, persistence and concurrent share rotation',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }),
      namespace = `test-${randomUUID()}`;

    const storage = new PostgresStorage(pool, namespace),
      other = new PostgresStorage(pool, `${namespace}-other`);

    try {
      await storage.migrate();

      await assert.rejects(
        storage.transaction(async (tx) => {
          await tx.put('audit', 'rollback', {
            id: 'rollback',
            action: 'test',
            actor: 'local',
            at: 0,
          });

          throw new Error('rollback');
        }),
      );

      assert.equal(await storage.transaction((tx) => tx.get('audit', 'rollback')), undefined);

      const options = {
        storage,
        providers: [fakeProvider()],
        baseUrl: 'https://site.test/api/verily',
        siteName: 'Site',
        verifierName: 'Site',
        profileOrigins: ['https://site.test'],
      };

      const service = new VerilyService(options),
        flow = await service.start(alice);

      await service.callback(
        new URL(flow.authorizationUrl!).searchParams.get('state')!,
        flow.binding,
        'code',
      );

      const approvals = await Promise.all(
        [1, 2].map(() => service.approve(flow.flowId, flow.binding, alice, 'unlisted')),
      );

      assert.equal(approvals[0], approvals[1]);
      const id = approvals[0]!;

      assert.equal(await other.transaction((tx) => tx.get('connections', id)), undefined);

      const restarted = new VerilyService({
        ...options,
        storage: new PostgresStorage(pool, namespace),
      });

      assert.equal((await restarted.read(id, alice)).status, 'verified');
      const shares = await Promise.all(Array.from({ length: 8 }, () => restarted.share(id, alice)));

      const outcomes = await Promise.allSettled(
        shares.map((s) => service.shared(s!.url.split('/').at(-1)!)),
      );

      assert.equal(outcomes.filter((o) => o.status === 'fulfilled').length, 1);
      await service.revoke(id, alice);

      for (const share of shares)
        await assert.rejects(restarted.shared(share!.url.split('/').at(-1)!));
    } finally {
      await pool.query('DELETE FROM verily_records WHERE namespace=$1 OR namespace=$2', [
        namespace,
        `${namespace}-other`,
      ]);

      await pool.end();
    }
  },
);

test(
  'real Postgres: workers starting together on a new database all create the table',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    // A schema of its own, so the table is new here whatever else has run on this database.
    const schema = `migrate_${randomUUID().replaceAll('-', '')}`,
      admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });

    await admin.query(`CREATE SCHEMA ${schema}`);

    const pools = Array.from(
      { length: 8 },
      () =>
        new Pool({
          connectionString: process.env.TEST_DATABASE_URL,
          options: `-c search_path=${schema}`,
        }),
    );

    try {
      await Promise.all(pools.map((pool) => new PostgresStorage(pool).migrate()));
    } finally {
      await Promise.all(pools.map((pool) => pool.end()));
      await admin.query(`DROP SCHEMA ${schema} CASCADE`);
      await admin.end();
    }
  },
);

test(
  'real Postgres: the instance store rolls back, isolates namespaces and lists by prefix in order',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }),
      namespace = `test-${randomUUID()}`;

    const store = new PostgresStore(pool, namespace),
      other = new PostgresStore(pool, `${namespace}-other`);

    try {
      await Promise.all([store.migrate(), other.migrate()]);

      await assert.rejects(
        store.transaction(async (tx) => {
          await tx.put('rate/a', { count: 1 });

          throw new Error('rollback');
        }),
      );

      assert.equal(await store.get('rate/a'), undefined);

      await store.put('rate/b', { count: 2 });
      await store.put('rate/B', { count: 3 });
      await store.put('rate_/c', { count: 4 });
      await store.put('signing/pgp', 'armored');
      await store.put('rate/b', { count: 5 });

      // Byte order, and a prefix taken literally: `_` and `%` match only themselves.
      assert.deepEqual(await store.list('rate/'), [
        ['rate/B', { count: 3 }],
        ['rate/b', { count: 5 }],
      ]);

      assert.equal(await store.get('signing/pgp'), 'armored');
      assert.deepEqual(await other.list(''), []);

      // Concurrent increments each see the last, since transactions run one at a time.
      await Promise.all(
        Array.from({ length: 8 }, () =>
          store.transaction(async (tx) => {
            const held = (await tx.get<{ count: number }>('counter'))?.count ?? 0;

            await tx.put('counter', { count: held + 1 });
          }),
        ),
      );

      assert.deepEqual(await store.get('counter'), { count: 8 });

      await store.delete('rate/b');
      assert.equal(await store.get('rate/b'), undefined);
    } finally {
      await pool.query('DELETE FROM verily_instance WHERE namespace LIKE $1', [`${namespace}%`]);
      await pool.end();
    }
  },
);

test(
  'real Postgres: one holder is read by local id, without the write lock, and reads cannot write',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }),
      namespace = `test-${randomUUID()}`,
      storage = new PostgresStorage(pool, namespace),
      store = new PostgresStore(pool, namespace);

    const service = new VerilyService({
      storage,
      providers: [fakeProvider()],
      baseUrl: 'https://site.test/api/verily',
      siteName: 'Site',
      verifierName: 'Site',
      profileOrigins: ['https://site.test'],
    });

    const connect = async (local: LocalAccount) => {
      const flow = await service.start(local);
      const state = new URL(flow.authorizationUrl!).searchParams.get('state')!;

      await service.callback(state, flow.binding, 'code');

      return (await service.approve(flow.flowId, flow.binding, local, 'unlisted'))!;
    };

    try {
      await Promise.all([storage.migrate(), store.migrate()]);

      const mine = await connect(alice);

      for (let i = 0; i < 3; i++) await connect(bob);

      assert.deepEqual(
        (await service.mine(alice)).map((e) => e.id),
        [mine],
      );

      assert.equal((await service.mine(bob)).length, 3);

      // A read returns while another transaction holds the namespace lock.
      let release!: () => void;
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));

      const writer = storage.transaction(async () => {
        held();
        await new Promise<void>((resolve) => (release = resolve));
      });

      await holding;

      // a read that waits for the lock fails here instead of hanging the run
      let timer: NodeJS.Timeout | undefined;

      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('mine waited for the lock')), 2000);
      });

      try {
        assert.equal((await Promise.race([service.mine(alice), deadline])).length, 1);
      } finally {
        clearTimeout(timer);
        release();
        await writer;
      }

      await assert.rejects(
        storage.read((tx) => tx.delete('connections', mine)),
        /read-only transaction/,
      );

      await assert.rejects(
        store.read!((tx) => tx.put('a', 1)),
        /read-only transaction/,
      );
    } finally {
      await pool.query('DELETE FROM verily_records WHERE namespace=$1', [namespace]);
      await pool.query('DELETE FROM verily_instance WHERE namespace=$1', [namespace]);
      await pool.end();
    }
  },
);

test(
  'real Postgres: rate limits count without the instance lock and refuse all or nothing',
  { skip: !process.env.TEST_DATABASE_URL },
  async () => {
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }),
      namespace = `test-${randomUUID()}`,
      store = new PostgresStore(pool, namespace);

    try {
      await store.migrate();

      // concurrent requests on one bucket never pass its limit
      const passed = await Promise.all(
        Array.from({ length: 12 }, () => allow(store, [{ key: 'one', limit: 5 }])),
      );

      assert.equal(passed.filter(Boolean).length, 5);
      assert.equal((await store.get<{ count: number }>('rate/one'))?.count, 5);

      // a refusal undoes the count already made in a bucket sorted before it
      assert.equal(
        await allow(store, [
          { key: 'a-other', limit: 5 },
          { key: 'one', limit: 5 },
        ]),
        false,
      );

      assert.equal(await store.get('rate/a-other'), undefined);

      // a bucket whose window has passed starts again
      await store.put('rate/old', { count: 9, expiresAt: Date.now() - 1 });
      assert.equal(await allow(store, [{ key: 'old', limit: 5 }]), true);
      assert.equal((await store.get<{ count: number }>('rate/old'))?.count, 1);

      // a count goes through while another transaction holds the instance lock
      let release!: () => void;
      let held!: () => void;
      const holding = new Promise<void>((resolve) => (held = resolve));

      const writer = store.transaction(async () => {
        held();
        await new Promise<void>((resolve) => (release = resolve));
      });

      await holding;

      let timer: NodeJS.Timeout | undefined;

      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('allow waited for the lock')), 2000);
      });

      try {
        assert.equal(
          await Promise.race([allow(store, [{ key: 'free', limit: 5 }]), deadline]),
          true,
        );
      } finally {
        clearTimeout(timer);
        release();
        await writer;
      }
    } finally {
      await pool.query('DELETE FROM verily_instance WHERE namespace=$1', [namespace]);
      await pool.end();
    }
  },
);
