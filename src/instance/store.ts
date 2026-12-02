import type { Connection, Records, Share, Storage, Transaction } from '../core/index.js';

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
  /**
   * Counts a request against each bucket, a `{ count, expiresAt }` value at its key that
   * starts again once `expiresAt` has passed. Refuses, counting nothing, if any would go
   * over its limit. Without it, the count runs as a transaction.
   */
  allow?(buckets: { key: string; limit: number }[], windowMs: number): Promise<boolean>;
}

/**
 * Records also kept under one of their fields, so they are found without listing them all:
 * connections by their holder's local id and shares by their token's hash. Each key holds
 * the record's id. JSON quotes the field, so no field's prefix ends where another's does,
 * and it escapes a lone surrogate where encodeURIComponent would throw.
 */
const indexes = {
  connections: { name: 'connection-local', of: (value: unknown) => (value as Connection).local.id },
  shares: { name: 'share-token', of: (value: unknown) => (value as Share).tokenHash },
};

type Indexed = keyof typeof indexes;

const isIndexed = (kind: keyof Records): kind is Indexed => kind in indexes;

const under = (kind: Indexed, field: string) =>
  `verily/${indexes[kind].name}/${JSON.stringify(field)}/`;

/**
 * Set once every record of a kind has its key, for a store written before they were kept.
 * The backfill runs once, so every process on an older version must be stopped before the
 * first one on this version starts: a record an old process writes later has no key.
 */
const indexed = (kind: Indexed) => `verily/indexed/${indexes[kind].name}`;

function records(tx: KeyValue): Transaction {
  const record = (kind: keyof Records, id: string) => `verily/${kind}/${id}`;

  const found = async <K extends Indexed>(kind: K, field: string) => {
    const ids = (await tx.list<string>(under(kind, field))).map(([, id]) => id);
    const values = await Promise.all(ids.map((id) => tx.get<Records[K]>(record(kind, id))));

    return values.filter((value) => value !== undefined);
  };

  return {
    get: <K extends keyof Records>(kind: K, id: string) => tx.get<Records[K]>(record(kind, id)),
    async put(kind, id, value) {
      if (isIndexed(kind)) {
        const before = await tx.get(record(kind, id));
        const field = indexes[kind].of(value);

        if (before !== undefined && indexes[kind].of(before) !== field)
          await tx.delete(under(kind, indexes[kind].of(before)) + id);

        await tx.put(under(kind, field) + id, id);
      }

      await tx.put(record(kind, id), value);
    },
    async delete(kind, id) {
      if (isIndexed(kind)) {
        const before = await tx.get(record(kind, id));

        if (before !== undefined) await tx.delete(under(kind, indexes[kind].of(before)) + id);
      }

      await tx.delete(record(kind, id));
    },
    list: async <K extends keyof Records>(kind: K) =>
      (await tx.list<Records[K]>(`verily/${kind}/`)).map(([, value]) => value),
    listConnections: (localId) => found('connections', localId),
    findShare: async (tokenHash) => (await found('shares', tokenHash))[0],
  };
}

/** The library's record storage, kept in a store under `verily/<kind>/<id>`. */
export function recordStorage(store: Store): Storage {
  let built: Promise<void> | undefined;

  // Once per process, before any other work: gives a store written before the second keys
  // were kept its keys, in one transaction. A failure is tried again on the next call.
  const ready = () =>
    (built ??= store
      .transaction(async (tx) => {
        for (const kind of Object.keys(indexes) as Indexed[]) {
          if (await tx.get(indexed(kind))) continue;

          for (const [key, value] of await tx.list(`verily/${kind}/`)) {
            const id = key.slice(`verily/${kind}/`.length);

            await tx.put(under(kind, indexes[kind].of(value)) + id, id);
          }

          await tx.put(indexed(kind), true);
        }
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
