import { Pool, type PoolClient } from 'pg';
import type { Connection, Records, Share, Storage, Transaction } from '../core/index.js';

export { Pool } from 'pg';

/** One namespace per installation; account tables remain entirely application-owned. */
export class PostgresStorage implements Storage {
  constructor(
    readonly pool: Pool,
    readonly namespace = 'verily',
  ) {
    if (!namespace) throw new Error('Storage namespace required');
  }

  async migrate(): Promise<void> {
    const client = await this.pool.connect();

    try {
      await client.query('BEGIN');
      // IF NOT EXISTS does not make CREATE TABLE safe to race: two workers starting on a new
      // database both create the table's row type, and one fails. The table is shared by
      // every namespace, so the lock is one of its own rather than the namespace's.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended('verily migrate', 0))");

      await client.query(`CREATE TABLE IF NOT EXISTS verily_records (
        namespace text NOT NULL, kind text NOT NULL, id text NOT NULL, value jsonb NOT NULL,
        PRIMARY KEY (namespace, kind, id)
      )`);

      // listConnections filters on this expression, so one holder's records are read alone.
      await client.query(`CREATE INDEX IF NOT EXISTS verily_records_local
        ON verily_records (namespace, kind, (value->'local'->>'id'))`);

      // findShare looks a share up by its token's hash, on a public route.
      await client.query(`CREATE INDEX IF NOT EXISTS verily_records_token
        ON verily_records (namespace, kind, (value->>'tokenHash'))`);

      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');

      throw error;
    } finally {
      client.release();
    }
  }

  transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.run(work, true);
  }

  /** A snapshot needs no lock to be consistent, and Postgres rejects any write in it. */
  read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.run(work, false);
  }

  private async run<T>(work: (tx: Transaction) => Promise<T>, writes: boolean): Promise<T> {
    const client = await this.pool.connect();

    try {
      if (writes) {
        await client.query('BEGIN');

        // Serialize installation writes, including callback claims and share rotation across workers.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          this.namespace,
        ]);
      } else await client.query('BEGIN READ ONLY ISOLATION LEVEL REPEATABLE READ');

      const result = await work(this.operations(client));

      await client.query('COMMIT');

      return result;
    } catch (error) {
      await client.query('ROLLBACK');

      throw error;
    } finally {
      client.release();
    }
  }

  private operations(client: PoolClient): Transaction {
    const namespace = this.namespace;

    return {
      async get<K extends keyof Records>(kind: K, id: string) {
        const result = await client.query(
          'SELECT value FROM verily_records WHERE namespace=$1 AND kind=$2 AND id=$3',
          [namespace, kind, id],
        );

        return result.rows[0]?.value as Records[K] | undefined;
      },
      async put(kind, id, value) {
        await client.query(
          `INSERT INTO verily_records(namespace,kind,id,value) VALUES($1,$2,$3,$4)
          ON CONFLICT(namespace,kind,id) DO UPDATE SET value=EXCLUDED.value`,
          [namespace, kind, id, JSON.stringify(value)],
        );
      },
      async delete(kind, id) {
        await client.query('DELETE FROM verily_records WHERE namespace=$1 AND kind=$2 AND id=$3', [
          namespace,
          kind,
          id,
        ]);
      },
      async list<K extends keyof Records>(kind: K) {
        const result = await client.query(
          'SELECT value FROM verily_records WHERE namespace=$1 AND kind=$2',
          [namespace, kind],
        );

        return result.rows.map((row) => row.value as Records[K]);
      },
      async listConnections(localId) {
        const result = await client.query(
          `SELECT value FROM verily_records
          WHERE namespace=$1 AND kind='connections' AND value->'local'->>'id'=$2`,
          [namespace, localId],
        );

        return result.rows.map((row) => row.value as Connection);
      },
      async findShare(tokenHash) {
        const result = await client.query(
          `SELECT value FROM verily_records
          WHERE namespace=$1 AND kind='shares' AND value->>'tokenHash'=$2`,
          [namespace, tokenHash],
        );

        return result.rows[0]?.value as Share | undefined;
      },
    };
  }
}
