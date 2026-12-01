import { createHmac } from 'node:crypto';
import type { ExternalAccount, RedirectProvider } from '../core/index.js';

/**
 * Signs in through another Verily instance's provider app, for a site registered there.
 * The instance runs the provider's OAuth and hands back the account; this backend never
 * sees the provider, so every record it makes this way says which instance relayed it.
 */
export function relayProvider(options: {
  /** The instance's origin, such as `https://verily.example.com`. */
  instance: string;
  /** This site's id on the instance. */
  site: string;
  /** The site key the instance issued. Never sent: it signs each request. */
  key: string;
  /** The provider on the instance to relay, such as `discord`. */
  provider: { id: string; name: string };
  fetch?: typeof fetch;
}): RedirectProvider {
  const instance = new URL(options.instance).origin;

  if (!options.site || !options.key) throw new Error('Relay site and key required');

  const request = options.fetch ?? fetch;

  return {
    id: options.provider.id,
    name: options.provider.name,
    method: 'oauth',
    relay: instance,
    authorizationUrl({ state, challenge, redirectUri, local, account }) {
      // The instance logs which subject each relay was for.
      if (!local) throw new Error('A relay needs the local account');

      const url = new URL('/relay/authorize', instance);

      // Signed, so nobody can change the provider, the subject or where the code goes.
      url.searchParams.set(
        'token',
        sign(options.key, {
          site: options.site,
          op: 'authorize',
          subject: relaySubject(options.key, local.id),
          provider: options.provider.id,
          state,
          challenge,
          redirect_uri: redirectUri,
          // the account on record, so a renewal signs in as it instead of picking one
          ...(account ? { account } : {}),
          exp: Math.floor(Date.now() / 1000) + 240,
        }),
      );

      return url.href;
    },
    async authenticate({ code, verifier, redirectUri }) {
      const token = sign(options.key, {
        site: options.site,
        op: 'relay',
        // The instance refuses a code from any other provider.
        provider: options.provider.id,
        exp: Math.floor(Date.now() / 1000) + 60,
      });

      const response = await request(`${instance}/relay/token`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(15000),
        body: new URLSearchParams({ code, code_verifier: verifier, redirect_uri: redirectUri }),
      });

      const account: unknown = response.ok ? await response.json() : undefined;

      if (!valid(account)) throw new Error('Relay authentication failed');

      return {
        id: account.id,
        handle: account.handle,
        profileUrl: account.profileUrl,
        ...(typeof account.createdAt === 'number' ? { createdAt: account.createdAt } : {}),
      };
    },
  };
}

/**
 * How a relay names a local account to the instance. The id is private and a removal URL
 * reaches whoever starts it, so only this keyed hash travels. The consent page is given
 * the same value.
 *
 * shortcut: rotating the site key changes every value, so holders are asked to consent
 * again once; give relays their own secret if rotations become routine.
 */
export function relaySubject(key: string, id: string): string {
  return createHmac('sha256', key).update(`verily-relay-subject:${id}`).digest('base64url');
}

/** The same token format the instance checks for a site's reads. */
function sign(key: string, payload: object): string {
  const bytes = Buffer.from(JSON.stringify(payload));

  return `${bytes.toString('base64url')}.${createHmac('sha256', key).update(bytes).digest('base64url')}`;
}

function valid(value: unknown): value is ExternalAccount {
  if (typeof value !== 'object' || value === null) return false;

  const account = value as Record<string, unknown>;

  return (
    typeof account.id === 'string' &&
    account.id.length > 0 &&
    account.id.length <= 200 &&
    typeof account.handle === 'string' &&
    account.handle.length > 0 &&
    account.handle.length <= 200 &&
    typeof account.profileUrl === 'string' &&
    URL.canParse(account.profileUrl) &&
    new URL(account.profileUrl).protocol === 'https:' &&
    (account.createdAt === undefined ||
      (typeof account.createdAt === 'number' && Number.isFinite(account.createdAt)))
  );
}
