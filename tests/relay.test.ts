import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parse } from 'parse5';
import { relayProvider, relaySubject } from '../src/server/relay.js';
import { open } from '../src/instance/sites.js';
import { attestationLabel, relayNote, type Provider } from '../src/core/index.js';

import { VerilyService } from '../src/server/service.js';
import { alice as local, fakeProvider, MemoryStorage } from './helpers.js';

/** What a relay's authorize URL asks, as the instance reads it. */
const payloadOf = (url: string) => open('site-key', new URL(url).searchParams.get('token')!)!;

function relay(answer: () => Response, calls: { url: string; init?: RequestInit }[] = []) {
  return relayProvider({
    instance: 'https://verily.test/',
    site: 'site',
    key: 'site-key',
    provider: { id: 'discord', name: 'Discord' },
    fetch: (async (url, init) => {
      calls.push({ url: String(url), init });

      return answer();
    }) as typeof fetch,
  });
}

test('relay sends the holder to the instance and redeems the code with a signed request', async () => {
  const calls: { url: string; init?: RequestInit }[] = [];

  const provider = relay(
    () =>
      Response.json({
        id: '80351110224678912',
        handle: 'alice',
        profileUrl: 'https://discord.com/users/80351110224678912',
        createdAt: 1,
        extra: 'dropped',
      }),
    calls,
  );

  assert.equal(provider.relay, 'https://verily.test');

  const url = new URL(
    provider.authorizationUrl({
      state: 'state',
      challenge: 'challenge',
      redirectUri: 'https://site.test/callback',
      local,
    }),
  );

  assert.equal(url.origin + url.pathname, 'https://verily.test/relay/authorize');

  // the whole request is signed with the site key
  const asked = payloadOf(url.href);

  assert.equal(asked.site, 'site');
  assert.equal(asked.op, 'authorize');
  assert.equal(asked.provider, 'discord');
  assert.equal(asked.challenge, 'challenge');
  assert.equal(asked.redirect_uri, 'https://site.test/callback');

  // the private local id never reaches the browser, only a keyed hash of it
  assert.equal(asked.subject, relaySubject('site-key', local.id));
  assert.equal(JSON.stringify(asked).includes(local.id), false);
  assert.notEqual(relaySubject('other-key', local.id), relaySubject('site-key', local.id));

  assert.deepEqual(
    await provider.authenticate({
      code: 'code',
      verifier: 'verifier',
      redirectUri: 'https://site.test/callback',
    }),
    {
      id: '80351110224678912',
      handle: 'alice',
      profileUrl: 'https://discord.com/users/80351110224678912',
      createdAt: 1,
    },
  );

  assert.equal(calls[0]!.url, 'https://verily.test/relay/token');

  const body = new URLSearchParams(String(calls[0]!.init!.body));

  assert.equal(body.get('code'), 'code');
  assert.equal(body.get('code_verifier'), 'verifier');

  // the key signs the request and is never sent
  const bearer = new Headers(calls[0]!.init!.headers).get('authorization')!.slice(7);

  assert.equal(open('site-key', bearer)?.op, 'relay');
  assert.equal(JSON.stringify(calls[0]!.init).includes('site-key'), false);
});

test('relay needs the local account and refuses a bad answer', async () => {
  const provider = relay(() => Response.json({ id: '1', handle: 'a', profileUrl: 'javascript:x' }));

  assert.throws(() =>
    provider.authorizationUrl({ state: 's', challenge: 'c', redirectUri: 'https://site.test/cb' }),
  );

  await assert.rejects(
    provider.authenticate({ code: 'c', verifier: 'v', redirectUri: 'https://site.test/cb' }),
  );

  await assert.rejects(
    relay(() => new Response('no', { status: 403 })).authenticate({
      code: 'c',
      verifier: 'v',
      redirectUri: 'https://site.test/cb',
    }),
  );
});

test('a relayed sign-in reads like any other, and the arrow names the relay', () => {
  assert.equal(
    attestationLabel('oauth', { site: 'Site', provider: 'Discord' }),
    'Signed in with Discord',
  );

  assert.equal(relayNote('https://verily.test'), 'Relayed by verily.test');
});

test('a removal started by anyone never shows the private local id', async () => {
  const service = new VerilyService({
    storage: new MemoryStorage(),
    providers: [
      relay(() =>
        Response.json({ id: '7', handle: 'alice', profileUrl: 'https://discord.com/users/7' }),
      ),
    ],
    baseUrl: 'https://site.test/api/verily',
    siteName: 'Site',
    verifierName: 'Site',
    profileOrigins: ['https://site.test'],
  });

  const flow = await service.start(local);
  const state = String(payloadOf(flow.authorizationUrl!).state);

  await service.callback(state, flow.binding, 'code');

  const id = (await service.approve(flow.flowId, flow.binding, local, 'public'))!;

  for (const kind of ['share-revoke', 'revoke'] as const) {
    const removal = await service.start(undefined, id, kind);

    const asked = payloadOf(removal.authorizationUrl!);

    assert.equal(JSON.stringify(asked).includes(local.id), false);
    assert.equal(asked.subject, relaySubject('site-key', local.id));
  }

  const attestation = (await service.mine(local))[0]!.attestations.external[0];

  assert.equal(attestation.relay, 'https://verily.test');
});

/** A site library with relayed providers, signed in as the test holder. */
async function site(providers: Provider[] = [relay(() => new Response('unused'))]) {
  const { createVerily } = await import('../src/server/index.js');

  const app = createVerily({
    storage: new MemoryStorage(),
    providers,
    baseUrl: 'https://site.test/api/verily',
    siteName: 'Site',
    verifierName: 'site.test',
    profileOrigins: ['https://site.test'],
    reportUrl: 'mailto:reports@site.test',
    authenticate: async () => local,
  });

  const call = (path: string, cookie = '', body?: object | string) =>
    app.handle(
      new Request(`https://site.test/api/verily${path}`, {
        ...(body
          ? { method: 'POST', body: typeof body === 'string' ? body : JSON.stringify(body) }
          : {}),
        headers: {
          origin: 'https://site.test',
          'content-type':
            typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json',
          ...(typeof body === 'string' ? {} : { accept: 'application/json' }),
          ...(cookie ? { cookie } : {}),
        },
      }),
    );

  const cookieOf = (response: Response) => response.headers.get('set-cookie')!.split(';')[0]!;

  return { app, call, cookieOf };
}

/** A site with direct GitHub first and relayed Discord, and a record made through the relay. */
async function relayedRecord(visibility: 'public' | 'unlisted' = 'unlisted') {
  const relayed = relay(() =>
    Response.json({ id: '7', handle: 'alice', profileUrl: 'https://discord.com/users/7' }),
  );

  const s = await site([fakeProvider(), relayed]);
  const flow = await s.app.service.start(local, undefined, 'connect', { provider: 'discord' });
  const state = String(payloadOf(flow.authorizationUrl!).state);

  await s.app.service.callback(state, flow.binding, 'code');

  const id = (await s.app.service.approve(flow.flowId, flow.binding, local, visibility))!;

  return { ...s, id };
}

test('relayed providers must all go through one instance', async () => {
  const elsewhere = relayProvider({
    instance: 'https://other.test',
    site: 'site',
    key: 'site-key',
    provider: { id: 'github', name: 'GitHub' },
  });

  await assert.rejects(site([relay(() => new Response('unused')), elsewhere]));
});

test('the evidence of a relayed sign-in names the relay only on the arrow', async () => {
  const s = await relayedRecord('public');

  const evidence = await (
    await s.app.handle(new Request(`https://site.test/api/verily/connections/${s.id}`))
  ).text();

  // Parsed, since a <details> inside a <p> would end it early and leave the note's styles.
  type Node = {
    nodeName: string;
    attrs?: { name: string; value: string }[];
    childNodes?: Node[];
    parentNode?: Node;
  };

  const find = (node: Node, name: string): Node | undefined =>
    node.nodeName === name ? node : node.childNodes?.map((c) => find(c, name)).find(Boolean);

  const details = find(parse(evidence) as Node, 'details')!;

  assert.equal(details.parentNode?.attrs?.find((a) => a.name === 'class')?.value, 'how');

  assert.match(
    evidence,
    /Signed in with Discord\s*<details class="relayed"><summary title="Relayed by verily\.test" aria-label="Relayed by verily\.test"><svg[\s\S]*?<\/summary><span>Relayed by verily\.test<\/span><\/details>/,
  );
});

test('the badge and every page that offers a relayed sign-in say who relays it', async () => {
  const s = await relayedRecord();

  const line = 'Sign-in relayed by verily.test';

  const about =
    "Site signs you in through verily.test's apps, not its own. verily.test passes your account id and username to Site, and keeps only a log of each relay with your id hashed.";

  const methods = (await (await s.call('/methods')).json()) as {
    relayedBy?: string;
    relayedAbout?: string;
    relayedWhich?: string;
  };

  assert.equal(methods.relayedBy, line);
  assert.equal(methods.relayedAbout, about);
  assert.equal(methods.relayedWhich, 'Relayed: Discord');

  // removals included, which have nobody signed in here
  for (const page of [
    '/verify',
    `/renew/${s.id}`,
    `/external-revoke/${s.id}`,
    `/external-share-revoke/${s.id}`,
  ])
    assert.match(
      await (await s.call(page)).text(),
      /<details class="fine which"><summary>Sign-in relayed by verily\.test <span class="ask" aria-label="What this means">\?<\/span><\/summary><p>Site signs you in through verily\.test(&#39;|')s apps, not its own\. [^<]+ with your id hashed\.<\/p><p>Relayed: Discord<\/p><\/details>/,
      page,
    );

  // a site with nothing relayed says nothing about it
  const direct = await site([fakeProvider()]);

  assert.equal(
    ((await (await direct.call('/methods')).json()) as { relayedBy?: string }).relayedBy,
    undefined,
  );
});

test('a relayed sign-in starts straight away, a renewal included', async () => {
  const s = await relayedRecord();
  const start = { kind: 'connect', provider: 'discord', method: 'oauth' };

  assert.equal((await s.call('/sessions', '', start)).status, 200);
  assert.equal((await s.call('/sessions', '', { kind: 'renew', connectionId: s.id })).status, 200);
});
