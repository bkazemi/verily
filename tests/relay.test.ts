import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relayProvider, relaySubject } from '../src/server/relay.js';
import { open } from '../src/instance/sites.js';
import { attestationLabel } from '../src/core/index.js';

import { VerilyService } from '../src/server/service.js';
import { alice as local, MemoryStorage } from './helpers.js';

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
  assert.equal(url.searchParams.get('site'), 'site');
  // the private local id never reaches the browser, only a keyed hash of it
  assert.equal(url.searchParams.get('local'), relaySubject('site-key', local.id));
  assert.equal(url.href.includes(local.id), false);
  assert.notEqual(relaySubject('other-key', local.id), relaySubject('site-key', local.id));
  assert.equal(url.searchParams.get('provider'), 'discord');
  assert.equal(url.searchParams.get('code_challenge'), 'challenge');
  assert.equal(url.searchParams.get('redirect_uri'), 'https://site.test/callback');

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

test('a relayed sign-in names the relay', () => {
  assert.equal(
    attestationLabel(
      'oauth',
      { site: 'Site', provider: 'Discord' },
      { relay: 'https://verily.test' },
    ),
    'Signed in with Discord, relayed by verily.test',
  );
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
  const state = new URL(flow.authorizationUrl!).searchParams.get('state')!;

  await service.callback(state, flow.binding, 'code');

  const id = (await service.approve(flow.flowId, flow.binding, local, 'public'))!;

  for (const kind of ['share-revoke', 'revoke'] as const) {
    const removal = await service.start(undefined, id, kind);

    assert.equal(removal.authorizationUrl!.includes(local.id), false);

    assert.equal(
      new URL(removal.authorizationUrl!).searchParams.get('local'),
      relaySubject('site-key', local.id),
    );
  }

  const attestation = (await service.mine(local))[0]!.attestations.external[0];

  assert.equal(attestation.relay, 'https://verily.test');
});
