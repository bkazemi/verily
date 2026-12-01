import type { Connection, Records, Storage, Transaction } from '../core/index.js';

/** Reads and writes values by key. Values are plain JSON. */
export interface KeyValue {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
  /** Every entry whose key starts with `prefix`. */
  list<T>(prefix: string): Promise<[string, T][]>;
}

/**
 * Where an instance keeps everything: the library's records and its own data, such as
 * owner sessions, site sessions, handoffs and rate limits. A host supplies one of these.
 *
 * `transaction` must run one at a time and write nothing if `work` rejects.
 */
export interface Store extends KeyValue {
  transaction<T>(work: (tx: KeyValue) => Promise<T>): Promise<T>;
  /**
   * Work that writes nothing, on one consistent state, without waiting for `transaction`.
   * Without it, reads run as transactions.
   */
  read?<T>(work: (tx: KeyValue) => Promise<T>): Promise<T>;
}

/**
 * Each connection's id, also kept under its holder's local id so one holder's are listed
 * alone. JSON quotes the id, so no id's prefix ends where another's does, and it escapes
 * a lone surrogate where encodeURIComponent would throw.
 */
const byLocal = (localId: string) => `verily/connection-local/${JSON.stringify(localId)}/`;

/**
 * Set once every connection has its `byLocal` key, for a store written before they were kept.
 * The backfill runs once, so every process on an older version must be stopped before the
 * first one on this version starts: a record an old process writes later has no key.
 */
const indexed = 'verily/indexed/connection-local';

function records(tx: KeyValue): Transaction {
  const record = (kind: keyof Records, id: string) => `verily/${kind}/${id}`;

  return {
    get: <K extends keyof Records>(kind: K, id: string) => tx.get<Records[K]>(record(kind, id)),
    async put(kind, id, value) {
      if (kind === 'connections') {
        const before = await tx.get<Connection>(record(kind, id));
        const localId = (value as Connection).local.id;

        if (before && before.local.id !== localId) await tx.delete(byLocal(before.local.id) + id);

        await tx.put(byLocal(localId) + id, id);
      }

      await tx.put(record(kind, id), value);
    },
    async delete(kind, id) {
      if (kind === 'connections') {
        const before = await tx.get<Connection>(record(kind, id));

        if (before) await tx.delete(byLocal(before.local.id) + id);
      }

      await tx.delete(record(kind, id));
    },
    list: async <K extends keyof Records>(kind: K) =>
      (await tx.list<Records[K]>(`verily/${kind}/`)).map(([, value]) => value),
    async listConnections(localId) {
      const ids = (await tx.list<string>(byLocal(localId))).map(([, id]) => id);

      const found = await Promise.all(
        ids.map((id) => tx.get<Connection>(record('connections', id))),
      );

      return found.filter((connection) => connection !== undefined);
    },
  };
}

/** The library's record storage, kept in a store under `verily/<kind>/<id>`. */
export function recordStorage(store: Store): Storage {
  let built: Promise<void> | undefined;

  // Once per process, before any other work: gives a store written before the byLocal keys
  // were kept its keys, in one transaction. A failure is tried again on the next call.
  const ready = () =>
    (built ??= store
      .transaction(async (tx) => {
        if (await tx.get(indexed)) return;

        for (const [, connection] of await tx.list<Connection>('verily/connections/'))
          await tx.put(byLocal(connection.local.id) + connection.id, connection.id);

        await tx.put(indexed, true);
      })
      .catch((error) => {
        built = undefined;

        throw error;
      }));

  return {
    transaction: async (work) => {
      await ready();

      return store.transaction((tx) => work(records(tx)));
    },
    read: async (work) => {
      await ready();

      const run = store.read?.bind(store) ?? store.transaction.bind(store);

      return run((tx) => work(records(tx)));
    },
  };
}
