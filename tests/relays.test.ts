import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relayProvider } from '../src/server/relay.js';
import { hash } from '../src/server/service.js';
import { open, sign, type Site } from '../src/instance/sites.js';
import { alice, fakeProvider, memoryInstance } from './helpers.js';

const key = 'p'.repeat(43);

const partner: Site = {
  id: 'partner',
  name: 'Partner',
  origin: 'https://partner.test',
  authorizeUrl: 'https://partner.test/verily/authorize',
  returnUrl: 'https://partner.test/verily/return',
  key,
};

const redirectUri = 'https://partner.test/verily/callback';
const verifier = 'site-verifier';
const seconds = () => Math.floor(Date.now() / 1000);

function setup() {
  const site = { ...partner };

  const f = memoryInstance({
    providers: [fakeProvider(), { ...fakeProvider(), id: 'discord', name: 'Discord' }],
    sites: new Map([['partner', site]]),
  });

  const handle = ((input: string, init: RequestInit) =>
    f.instance.handle(new Request(input, init))) as typeof fetch;

  const relayFor = (id: string, name: string) =>
    relayProvider({
      instance: 'https://instance.test',
      site: 'partner',
      key,
      provider: { id, name },
      fetch: handle,
    });

  /** A browser: it keeps the cookies the instance sets and sends them back. */
  function browser() {
    const jar = new Map<string, string>();

    async function send(url: string) {
      const response = await f.instance.handle(
        new Request(url, {
          headers: jar.size ? { cookie: [...jar].map(([n, v]) => `${n}=${v}`).join('; ') } : {},
        }),
      );

      for (const cookie of response.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const [name, value] = pair!.split('=') as [string, string];

        if (/Max-Age=0\b/.test(cookie)) jar.delete(name);
        else jar.set(name, value);
      }

      return response;
    }

    /** Starts a relay and returns the provider address the hand-off page moves on to. */
    async function start(provider = relayFor('github', 'GitHub'), state = 'site-state') {
      const page = await send(
        provider.authorizationUrl({
          state,
          challenge: hash(verifier),
          redirectUri,
          local: alice,
        }),
      );

      assert.equal(page.status, 200);

      return new URL(page.headers.get('refresh')!.replace(/^0; url=/, ''));
    }

    /** The provider sending the holder back to the instance. */
    const back = (onward: URL) =>
      send(`https://instance.test/callback?state=${onward.searchParams.get('state')}&code=ok`);

    /** A whole relay, up to the redirect back to the site. */
    const relay = async (provider?: ReturnType<typeof relayFor>) => back(await start(provider));

    return { send, start, relay, back };
  }

  const codeOf = (response: Response) => {
    assert.equal(response.status, 303);

    return new URL(response.headers.get('location')!).searchParams.get('code')!;
  };

  return { f, site, relayFor, browser, codeOf, relay: relayFor('github', 'GitHub') };
}

test('a relay signs the holder in and hands the site the account once', async () => {
  const r = setup();
  const code = r.codeOf(await r.browser().relay());

  assert.deepEqual(await r.relay.authenticate({ code, verifier, redirectUri }), {
    id: '42',
    handle: 'known-alice',
    profileUrl: 'https://github.com/known-alice',
  });

  await assert.rejects(r.relay.authenticate({ code, verifier, redirectUri }));

  const log = await r.f.store.list<Record<string, unknown>>('relay/log/');

  assert.equal(log.length, 1);
  assert.equal(log[0]![1].site, 'partner');

  // the external id is kept only as a hash
  assert.equal(log[0]![1].external, hash('github:42'));
  assert.equal(Object.values(log[0]![1]).includes('42'), false);
});

test('the code needs the right verifier and the provider the site asked for', async () => {
  const r = setup();
  const holder = r.browser();
  const code = r.codeOf(await holder.relay());

  await assert.rejects(r.relay.authenticate({ code, verifier: 'wrong', redirectUri }));

  // a code is spent by a failed attempt too
  await assert.rejects(r.relay.authenticate({ code, verifier, redirectUri }));

  // a Discord sign-in is not the answer to a GitHub relay
  const discord = r.codeOf(await holder.relay(r.relayFor('discord', 'Discord')));

  await assert.rejects(r.relay.authenticate({ code: discord, verifier, redirectUri }));
});

test('an expired code is refused even with the right verifier', async () => {
  const r = setup();
  const code = r.codeOf(await r.browser().relay());
  const stored = `relay/code/${hash(code)}`;
  const held = (await r.f.store.get<Record<string, unknown>>(stored))!;

  await r.f.store.put(stored, { ...held, expiresAt: Date.now() - 1 });

  await assert.rejects(r.relay.authenticate({ code, verifier, redirectUri }));
});

test('a provider the site turns off mid-relay releases no account', async () => {
  const r = setup();
  const holder = r.browser();

  // turned off while the holder is at the provider
  const onward = await holder.start();

  r.site.providers = ['discord'];
  assert.equal((await holder.back(onward)).status, 403);

  // turned off after the code was issued
  r.site.providers = undefined;

  const code = r.codeOf(await holder.relay());

  r.site.providers = ['discord'];
  await assert.rejects(r.relay.authenticate({ code, verifier, redirectUri }));
});

test('the callback needs the browser that started it', async () => {
  const r = setup();
  const onward = await r.browser().start();

  assert.equal((await r.browser().back(onward)).status, 403);
});

test('a refused provider sign-in sends the holder back without a code', async () => {
  const r = setup();
  const holder = r.browser();
  const onward = await holder.start();

  const refused = await holder.send(
    `https://instance.test/callback?state=${onward.searchParams.get('state')}&error=access_denied`,
  );

  const back = new URL(refused.headers.get('location')!);

  assert.equal(back.searchParams.get('error'), 'access_denied');
  assert.equal(back.searchParams.has('code'), false);
});

test('an authorize request is refused unless the site signed it unchanged', async () => {
  const r = setup();

  const url = new URL(
    r.relay.authorizationUrl({ state: 's', challenge: 'c', redirectUri, local: alice }),
  );

  const payload = open(key, url.searchParams.get('token')!)!;

  for (const changed of [
    sign(key, { ...payload, redirect_uri: 'https://evil.test/callback' }),
    sign('x'.repeat(43), { ...payload, provider: 'discord' }),
  ]) {
    url.searchParams.set('token', changed);
    assert.equal((await r.browser().send(url.href)).status, 404);
  }
});

test('two relays started in one browser both finish', async () => {
  const r = setup();
  const holder = r.browser();
  const first = await holder.start(r.relay, 'first');
  const second = await holder.start(r.relay, 'second');

  for (const [onward, state] of [
    [first, 'first'],
    [second, 'second'],
  ] as const) {
    const callback = await holder.back(onward);

    assert.equal(callback.status, 303);
    assert.equal(new URL(callback.headers.get('location')!).searchParams.get('state'), state);
  }
});

test('forged requests do not spend the site allowance', async () => {
  const r = setup();

  const forgedToken = sign('x'.repeat(43), {
    site: 'partner',
    op: 'relay',
    provider: 'github',
    exp: seconds() + 60,
  });

  const forgedStart = sign('x'.repeat(43), {
    site: 'partner',
    op: 'authorize',
    exp: seconds() + 60,
  });

  for (let i = 0; i < 10; i++) {
    await r.f.instance.handle(
      new Request('https://instance.test/relay/token', {
        method: 'POST',
        headers: { authorization: `Bearer ${forgedToken}` },
        body: 'code=x',
      }),
    );

    await r.f.instance.handle(
      new Request(`https://instance.test/relay/authorize?token=${forgedStart}`),
    );
  }

  // none of them reached the site's buckets
  assert.equal(await r.f.store.get('rate/relay/partner'), undefined);
  assert.equal(await r.f.store.get('rate/site/partner'), undefined);

  // a signed relay start is charged to the site
  await r.browser().start();
  assert.notEqual(await r.f.store.get('rate/site/partner'), undefined);
});

test('upkeep drops relay log entries past 90 days and keeps the rest', async () => {
  const r = setup();
  const day = 86400000;

  await r.f.store.put('relay/log/old', { at: Date.now() - 91 * day });
  await r.f.store.put('relay/log/new', { at: Date.now() - 89 * day });
  await r.f.instance.upkeep();

  assert.deepEqual(
    (await r.f.store.list('relay/log/')).map(([key]) => key),
    ['relay/log/new'],
  );
});

test('a relay passes the account on record to the provider, and only one the site signed', async () => {
  const r = setup();
  const account = { id: '42', handle: 'known-alice', profileUrl: 'https://github.com/known-alice' };

  const asked = r.relay.authorizationUrl({
    state: 's',
    challenge: 'c',
    redirectUri,
    local: alice,
    account,
  });

  const page = await r.browser().send(asked);
  const onward = new URL(page.headers.get('refresh')!.replace(/^0; url=/, ''));

  assert.equal(onward.searchParams.get('login'), 'known-alice');

  // a malformed account is refused, not passed along
  const url = new URL(asked);
  const payload = open(key, url.searchParams.get('token')!)!;

  url.searchParams.set('token', sign(key, { ...payload, account: { handle: 7 } }));
  assert.equal((await r.browser().send(url.href)).status, 404);
});
