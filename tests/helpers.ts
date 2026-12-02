import { Refused } from '../src/core/index.js';
import type {
  Instruction,
  Records,
  Storage,
  Transaction,
  RedirectProvider,
  ArtifactProvider,
} from '../src/core/index.js';
import type { KeyValue, Store } from '../src/instance/store.js';
import { createInstance, type Instance, type InstanceOptions } from '../src/instance/index.js';
import { sign, type Sites } from '../src/instance/sites.js';
import type { DnsOptions } from '../src/server/domain.js';

/** Instructions reach a page as pieces, so a test that reads them as prose joins them. */
export const written = (parts: Instruction[]) =>
  parts
    .map((part) =>
      typeof part === 'string'
        ? part
        : Array.isArray(part)
          ? part.map((piece) => (typeof piece === 'string' ? piece : piece.text)).join('')
          : part.code,
    )
    .join('\n');

export class MemoryStorage implements Storage {
  rows = new Map<string, unknown>();
  private tail: Promise<unknown> = Promise.resolve();

  transaction<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    const operation = this.tail.then(async () => {
      const rows = structuredClone(this.rows);

      const result = await work({
        async get<K extends keyof Records>(kind: K, id: string) {
          return structuredClone(rows.get(`${kind}:${id}`)) as Records[K] | undefined;
        },
        async put(kind, id, value) {
          rows.set(`${kind}:${id}`, structuredClone(value));
        },
        async delete(kind, id) {
          rows.delete(`${kind}:${id}`);
        },
        async list<K extends keyof Records>(kind: K) {
          return [...rows]
            .filter(([key]) => key.startsWith(`${kind}:`))
            .map(([, value]) => structuredClone(value) as Records[K]);
        },
        async listConnections(localId) {
          return (await this.list('connections')).filter((c) => c.local.id === localId);
        },
        async findShare(tokenHash) {
          return (await this.list('shares')).find((s) => s.tokenHash === tokenHash);
        },
      });

      this.rows = rows;

      return result;
    });

    this.tail = operation.catch(() => {});

    return operation;
  }

  read<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.transaction(work);
  }
}

/** An instance store in memory: one transaction at a time, and nothing kept from a failed one. */
export class MemoryStore implements Store {
  rows = new Map<string, unknown>();
  private tail: Promise<unknown> = Promise.resolve();

  private over(rows: Map<string, unknown>): KeyValue {
    return {
      get: async <T>(key: string) => structuredClone(rows.get(key)) as T | undefined,
      put: async (key, value) => void rows.set(key, structuredClone(value)),
      delete: async (key) => void rows.delete(key),
      list: async <T>(prefix: string) =>
        [...rows]
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([key, value]) => [key, structuredClone(value)] as [string, T]),
    };
  }

  get: KeyValue['get'] = (key) => this.over(this.rows).get(key);

  put: KeyValue['put'] = (key, value) => this.over(this.rows).put(key, value);

  delete: KeyValue['delete'] = (key) => this.over(this.rows).delete(key);

  list: KeyValue['list'] = (prefix) => this.over(this.rows).list(prefix);

  transaction<T>(work: (tx: KeyValue) => Promise<T>): Promise<T> {
    const operation = this.tail.then(async () => {
      const rows = structuredClone(this.rows);
      const result = await work(this.over(rows));

      this.rows = rows;

      return result;
    });

    this.tail = operation.catch(() => {});

    return operation;
  }
}

export const alice = {
  id: 'private-local-1',
  label: 'Alice',
  reference: 'member-1',
  profileUrl: 'https://site.test/users/1',
};

export const bob = { id: 'private-local-2', label: 'Bob', reference: 'member-2' };

/** A link whose local side is a page rather than one of the site's accounts. */
export const projectPage = {
  id: 'private-local-3',
  kind: 'page' as const,
  label: 'Verily project page',
  reference: 'site.test/projects/verily',
  profileUrl: 'https://site.test/projects/verily',
};

export function fakeProvider(): RedirectProvider & { calls: number; externalId: string } {
  return {
    id: 'github',
    name: 'GitHub',
    calls: 0,
    externalId: '42',
    authorizationUrl({ state, challenge, redirectUri, account }) {
      return `https://provider.test/authorize?${new URLSearchParams({ state, challenge, redirect_uri: redirectUri, ...(account ? { login: account.handle } : {}) })}`;
    },
    async authenticate() {
      this.calls++;

      return {
        id: this.externalId,
        handle: 'known-alice',
        profileUrl: 'https://github.com/known-alice',
      };
    },
  };
}

/** Holder-paced counterpart to fakeProvider: nothing is fetched, the artifact is a map. */
export function fakeArtifactProvider(): ArtifactProvider & {
  artifacts: Map<string, string>;
  externalId: string;
  calls: number;
} {
  const artifacts = new Map<string, string>();

  return {
    id: 'notes',
    name: 'Notes',
    method: 'gist',
    artifact: 'location',
    artifacts,
    externalId: '42',
    calls: 0,
    instructions: (expect) => ['Publish this line:', { code: expect }],
    verify({ artifact, expect }) {
      this.calls += 1;

      if (new URL(artifact).host !== 'notes.test') throw new Error('Not a notes address');

      // A reason for the holder, beside the check above whose error is only the backend's.
      if (artifacts.get(artifact) !== expect) throw new Refused('Line not found');

      return Promise.resolve({
        id: this.externalId,
        handle: 'alice',
        profileUrl: 'https://notes.test/alice',
      });
    },
  };
}

/**
 * A provider whose proof this backend publishes rather than reads. Nothing is fetched to
 * establish it; the only thing left to ask later is whether the holder withdrew the
 * identity, which is what `gone` stands in for.
 */
export function fakeDocumentProvider(): ArtifactProvider & {
  gone: boolean;
  fail: boolean;
  externalId: string;
  calls: number;
} {
  return {
    id: 'keys',
    name: 'Keys',
    method: 'signature',
    artifact: 'document',
    gone: false,
    fail: false,
    externalId: 'FINGERPRINT',
    calls: 0,
    instructions: (expect) => ['Sign this line and paste the result:', { code: expect }],
    verify({ artifact, expect }) {
      if (!artifact.includes(expect)) throw new Error('Line not signed');

      return Promise.resolve({
        id: this.externalId,
        // A key, not an account: nobody issued it, so it is never written as a handle.
        kind: 'key' as const,
        handle: 'AAAA BBBB',
        profileUrl: 'https://keys.test/AAAABBBB',
      });
    },
    withdrawn() {
      this.calls += 1;

      if (this.fail) throw new Error('Keyserver unavailable');

      return Promise.resolve(this.gone);
    },
  };
}

/**
 * DNS that answers from `records`, a name such as `_verily.example.test` to its TXT
 * values, read at the time of each lookup. A name set to null gets no answer at all.
 */
export const fakeDns = (records: Map<string, string[] | null>): DnsOptions => ({
  fetch: async (input) => {
    const name = new URL(String(input)).searchParams.get('name')!;

    if (records.get(name) === null) throw new Error('unanswered');

    return Response.json({
      Status: 0,
      Answer: (records.get(name) ?? []).map((value) => ({
        name: `${name}.`,
        type: 16,
        data: `"${value}"`,
      })),
    });
  },
});

/** DNS that never answers, so a test makes no lookup over the network. */
export const offlineDns: DnsOptions = {
  fetch: async () => {
    throw new Error('offline');
  },
};

/**
 * An instance at https://instance.test on a store in memory, with `request` and `post`
 * sending what a form on the instance's own pages would.
 */
export function memoryInstance(
  options: Partial<InstanceOptions> = {},
  store = new MemoryStore(),
): {
  store: MemoryStore;
  instance: Pick<Instance, 'handle' | 'upkeep'>;
  request: (path: string, init?: RequestInit) => Promise<Response>;
  post: (
    path: string,
    fields: Record<string, string | string[]>,
    cookie?: string,
  ) => Promise<Response>;
} {
  const instance = createInstance({
    store,
    origin: 'https://instance.test',
    siteName: 'Instance Site',
    owner: { label: 'owner', reference: 'the owner', profileUrl: 'https://owner.test/' },
    ownerKey: 'k'.repeat(43),
    reportUrl: 'mailto:reports@instance.test',
    providers: [fakeProvider()],
    signingKey: false,
    ...options,
  });

  const request = (path: string, init: RequestInit = {}) =>
    instance.handle(
      new Request(`https://instance.test${path}`, {
        ...init,
        headers: {
          origin: 'https://instance.test',
          'content-type': 'application/x-www-form-urlencoded',
          ...init.headers,
        },
      }),
    );

  /** A form post. A field given as a list is sent once for each value. */
  const post = (path: string, fields: Record<string, string | string[]>, cookie = '') =>
    request(path, {
      method: 'POST',
      headers: cookie ? { cookie } : {},
      body: new URLSearchParams(
        Object.entries(fields).flatMap(([name, value]) =>
          (Array.isArray(value) ? value : [value]).map((one) => [name, one]),
        ),
      ).toString(),
    });

  return { store, instance, request, post };
}

/** The status a site backend's read of its connections gets, signed with `key`. */
export async function readStatus(
  request: (path: string, init?: RequestInit) => Promise<Response>,
  site: string,
  key: string,
): Promise<number> {
  const token = sign(key, {
    site,
    op: 'read',
    ids: ['someone'],
    exp: Math.floor(Date.now() / 1000) + 60,
  });

  return (await request('/site/connections', { headers: { authorization: `Bearer ${token}` } }))
    .status;
}

/**
 * Opens a session for the user `someone` of site `id`, through a handoff signed with
 * `key`, and returns the session's cookie as a browser would send it.
 */
export async function openSession(sites: Sites, id: string, key: string): Promise<string> {
  const begun = (await sites.begin(id, 'connect'))!;

  const started = await sites.start(
    new Request('https://instance.test/handoff/accept', {
      headers: { cookie: begun.cookie.split(';')[0]! },
    }),
    sign(key, {
      site: id,
      state: new URL(begun.location).searchParams.get('state')!,
      id: 'someone',
      label: 'someone',
      reference: 'someone',
      txn: 'txn',
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
    (local) => local,
  );

  return started!.cookies[0]!.split(';')[0]!;
}
