import { timingSafeEqual } from 'node:crypto';
import { isRedirectProvider, type ExternalAccount, type Provider } from '../core/index.js';
import { html } from '../server/html.js';
import { hash, secret } from '../server/service.js';
import { retentionMs } from './privacy.js';
import { readCookie, respond, safeHeaders, see, setCookie, unavailable } from './page.js';
import { handoffMs, peek, verified, type Site, type Sites } from './sites.js';
import type { Store } from './store.js';

/** How long a relay may take, from `/relay/authorize` to the provider's callback. */
const txnMs = 10 * 60000;

/** How long the site has to redeem a code. */
const codeMs = 60000;

/** One cookie per transaction, so a second relay in another tab leaves the first intact. */
const bindingCookie = (state: string) => `verily_relay_${hash(state).slice(0, 16)}`;

/** A relay waiting on the provider's callback. */
interface Txn {
  site: string;
  subject: string;
  provider: string;
  /** The site's own state and PKCE challenge, handed back and checked at the end. */
  state: string;
  challenge: string;
  redirectUri: string;
  /** This instance's PKCE verifier with the provider. */
  verifier: string;
  binding: string;
  expiresAt: number;
}

/** An account waiting for the site's backend to redeem it. */
interface Code {
  site: string;
  /** The provider that signed the holder in, which the site must name to redeem it. */
  provider: string;
  challenge: string;
  redirectUri: string;
  account: ExternalAccount;
  expiresAt: number;
}

const string = (value: unknown, max = 500): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

/** An account a site names for its holder to sign in as: only ever a hint to the provider. */
const accountHint = (value: unknown) =>
  typeof value === 'object' &&
  value !== null &&
  string((value as ExternalAccount).id) &&
  string((value as ExternalAccount).handle) &&
  string((value as ExternalAccount).profileUrl, 2000);

const same = (a: string, b: string) => timingSafeEqual(Buffer.from(hash(a)), Buffer.from(hash(b)));

/** A URL on the site's own origin, which the relay may send a holder or a code to. */
const onSite = (site: Site, value: unknown): value is string => {
  try {
    return string(value, 2000) && new URL(value).origin === site.origin;
  } catch {
    return false;
  }
};

/** Back to the site's redirect URI with `params`, setting each of `cookies`. */
function back(redirectUri: string, params: Record<string, string>, cookies: string[] = []) {
  const location = new URL(redirectUri);

  for (const [name, value] of Object.entries(params)) location.searchParams.set(name, value);

  return see(location.href, cookies);
}

/**
 * Signs holders of a self-hosted site in with this instance's provider apps, and hands the
 * account to that site's backend. The holder starts each relay on the site, under a line
 * that says who relays it, and the site's signed request is its statement of that.
 * Nothing is kept but a short-lived transaction and code, and a log of what was relayed
 * with the external id hashed.
 */
export class Relays {
  constructor(
    private store: Store,
    private sites: Sites,
    private origin: string,
    private providers: Provider[],
  ) {}

  /** The providers a site may relay: sign-in providers it is allowed, never a relay itself. */
  relayable(site: Site) {
    const allowed = this.sites.providers(
      site,
      this.providers.map((p) => p.id),
    );

    return this.providers
      .filter(isRedirectProvider)
      .filter((p) => !p.relay && (!allowed || allowed.includes(p.id)));
  }

  /**
   * The site and provider, if the site is served and still relays the provider. Every
   * step that hands an account on asks this again, since either may change mid-relay.
   */
  private releasable(siteId: string, providerId: unknown) {
    const site = this.sites.active(siteId);
    const provider = site && this.relayable(site).find((p) => p.id === providerId);

    return site && provider ? { site, provider } : undefined;
  }

  /** A signed authorize request's parts, or undefined if the site's key did not sign it. */
  authorizing(url: URL) {
    const token = url.searchParams.get('token') ?? '';
    const site = this.sites.active(String(peek(token)?.site ?? ''));
    const payload = site && verified(site, token)?.payload;
    const provider = payload && this.releasable(site.id, payload.provider)?.provider;
    const now = Date.now();

    if (
      !site ||
      !payload ||
      !provider ||
      payload.site !== site.id ||
      payload.op !== 'authorize' ||
      typeof payload.exp !== 'number' ||
      payload.exp * 1000 <= now ||
      payload.exp * 1000 > now + handoffMs ||
      !string(payload.subject, 100) ||
      !string(payload.state) ||
      !string(payload.challenge, 200) ||
      !onSite(site, payload.redirect_uri) ||
      (payload.account !== undefined && !accountHint(payload.account))
    )
      return undefined;

    return {
      site,
      provider,
      subject: payload.subject,
      state: payload.state,
      challenge: payload.challenge,
      redirectUri: payload.redirect_uri,
      ...(payload.account !== undefined ? { account: payload.account as ExternalAccount } : {}),
    };
  }

  /**
   * Starts the instance's own sign-in for a site's holder, from a request the site signed.
   * Answers with a page that moves on to the provider, not a redirect: Chromium holds
   * every redirect after the site's form post to the site's form-action, which names this
   * instance but not the provider.
   */
  async authorize(url: URL): Promise<Response> {
    const asked = this.authorizing(url);

    if (!asked) return unavailable();

    const { site, provider } = asked;
    const state = secret();
    const binding = secret();
    const verifier = secret();

    await this.store.transaction((tx) =>
      tx.put<Txn>(`relay/txn/${hash(state)}`, {
        site: site.id,
        subject: asked.subject,
        provider: provider.id,
        state: asked.state,
        challenge: asked.challenge,
        redirectUri: asked.redirectUri,
        verifier,
        binding: hash(binding),
        expiresAt: Date.now() + txnMs,
      }),
    );

    const location = provider.authorizationUrl({
      state,
      challenge: hash(verifier),
      redirectUri: `${this.origin}/callback`,
      ...(asked.account ? { account: asked.account } : {}),
    });

    const response = respond(
      `Continue to ${provider.name}`,
      html`
        <p>Signing in to ${provider.name} for ${site.name}.</p>
        <p><a href="${location}">Continue to ${provider.name}</a></p>
      `,
      200,
      'single',
    );

    response.headers.set('Refresh', `0; url=${location}`);
    response.headers.append('Set-Cookie', setCookie(bindingCookie(state), binding, txnMs));

    return response;
  }

  /**
   * The provider's callback for a relay, or undefined where the state is not a relay's and
   * the library's own callback should answer.
   */
  async callback(request: Request, url: URL): Promise<Response | undefined> {
    const state = url.searchParams.get('state');

    if (!state) return undefined;

    const key = `relay/txn/${hash(state)}`;

    // Taken once, whatever happens next, so a callback cannot be replayed.
    const txn = await this.store.transaction(async (tx) => {
      const held = await tx.get<Txn>(key);

      if (held) await tx.delete(key);

      return held;
    });

    if (!txn) return undefined;

    const binding = readCookie(request, bindingCookie(state));
    const released = this.releasable(txn.site, txn.provider);
    const code = url.searchParams.get('error') ? undefined : url.searchParams.get('code');

    if (!released || txn.expiresAt <= Date.now() || !binding || !same(hash(binding), txn.binding))
      return unavailable(403);

    const { site, provider } = released;
    const cleared = setCookie(bindingCookie(state), '', 0);

    if (!code)
      return back(txn.redirectUri, { error: 'access_denied', state: txn.state }, [cleared]);

    let signedIn: ExternalAccount;

    try {
      signedIn = await provider.authenticate({
        code,
        verifier: txn.verifier,
        redirectUri: `${this.origin}/callback`,
      });
    } catch {
      return back(txn.redirectUri, { error: 'access_denied', state: txn.state }, [cleared]);
    }

    // Only what the site's record needs.
    const account: ExternalAccount = {
      id: signedIn.id,
      handle: signedIn.handle,
      profileUrl: signedIn.profileUrl,
      ...(signedIn.createdAt === undefined ? {} : { createdAt: signedIn.createdAt }),
    };

    const issued = secret();
    const now = Date.now();

    await this.store.transaction(async (tx) => {
      await tx.put<Code>(`relay/code/${hash(issued)}`, {
        site: site.id,
        provider: provider.id,
        challenge: txn.challenge,
        redirectUri: txn.redirectUri,
        account,
        expiresAt: now + codeMs,
      });

      // What Discord may ask proof of: which site got whose account, and when, on the
      // site's signed word that its holder started the relay. The instance did not see it.
      await tx.put(`relay/log/${now}-${hash(issued).slice(0, 8)}`, {
        site: site.id,
        provider: provider.id,
        subject: txn.subject,
        external: hash(`${provider.id}:${account.id}`),
        consent: 'the site states its holder started this relay, in its signed request',
        at: now,
      });
    });

    return back(txn.redirectUri, { code: issued, state: txn.state }, [cleared]);
  }

  /** Drops transactions and codes nobody came back for, and log entries past retention. */
  async prune(): Promise<void> {
    const now = Date.now();

    for (const prefix of ['relay/txn/', 'relay/code/'])
      for (const [key, held] of await this.store.list<{ expiresAt: number }>(prefix))
        if (held.expiresAt <= now) await this.store.transaction((tx) => tx.delete(key));

    for (const [key, entry] of await this.store.list<{ at: number }>('relay/log/'))
      if (entry.at + retentionMs <= now) await this.store.transaction((tx) => tx.delete(key));
  }

  /**
   * The site whose key signed a token request and the provider it expects, or undefined
   * if no site's key signed it.
   */
  signer(request: Request): { site: Site; provider: string } | undefined {
    const bearer = request.headers.get('authorization')?.match(/^Bearer (\S+)$/)?.[1] ?? '';
    const site = this.sites.active(String(peek(bearer)?.site ?? ''));
    const payload = site && verified(site, bearer)?.payload;
    const now = Date.now();

    return site &&
      payload &&
      payload.site === site.id &&
      payload.op === 'relay' &&
      typeof payload.exp === 'number' &&
      payload.exp * 1000 > now &&
      payload.exp * 1000 <= now + handoffMs &&
      string(payload.provider, 100)
      ? { site, provider: payload.provider }
      : undefined;
  }

  /**
   * The backend of `site`, which `signer` found, redeeming a code for the account, once,
   * with its PKCE verifier.
   */
  async token(request: Request, { site, provider }: { site: Site; provider: string }) {
    const now = Date.now();
    const form = new URLSearchParams(await request.text());
    const issued = form.get('code') ?? '';
    const verifier = form.get('code_verifier') ?? '';
    const key = `relay/code/${hash(issued)}`;

    const code = await this.store.transaction(async (tx) => {
      const held = await tx.get<Code>(key);

      if (held) await tx.delete(key);

      return held;
    });

    if (
      !code ||
      code.site !== site.id ||
      // A code is for the provider the site asked for, and one it still relays.
      code.provider !== provider ||
      !this.releasable(site.id, code.provider) ||
      code.expiresAt <= now ||
      code.redirectUri !== form.get('redirect_uri') ||
      !verifier ||
      !same(hash(verifier), code.challenge)
    )
      return unavailable(403);

    return new Response(JSON.stringify(code.account), {
      headers: { ...safeHeaders, 'Content-Type': 'application/json' },
    });
  }
}
