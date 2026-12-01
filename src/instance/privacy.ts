import { html } from '../server/html.js';
import { respond } from './page.js';

/** How long anything is kept after it ends: records, the audit trail and the relay log. */
export const retentionMs = 90 * 86400000;

/**
 * The instance's privacy page, describing what this code reads and keeps. `contact` is
 * the operator's email address, from `PRIVACY_CONTACT`.
 */
export function privacyPage(origin: string, contact?: string) {
  const host = new URL(origin).host;

  return respond(
    'Privacy',
    html`
      <p>
        ${host} checks that an account belongs to someone on a site, and shows the result to
        others if that person allows it.
      </p>
      <h2>What it reads when you sign in</h2>
      <p>
        From the provider you sign in with, it reads your account's id, username, profile URL
        and creation date. It reads nothing else, and it never posts to or changes your account.
        The other methods read only what you publish or enter: a domain, a profile link, a key or
        an email address.
      </p>
      <h2>What it keeps</h2>
      <ul>
        <li>
          Each record you approve: the account above, the site account it links to, who may see
          it, and when it was proved. A site can send a stand-in id for its account instead of
          the real one, and a relaying site always does.
        </li>
        <li>
          A log of each relayed sign-in, with the site, the provider, the time and a hash of your
          account id.
        </li>
        <li>
          A hash of your IP address, for rate limits. The address itself is never stored, and the
          hash is dropped when the limit resets.
        </li>
      </ul>
      <h2>Who sees it</h2>
      <p>
        Anyone can see a public record. The site that sent you can see an unlisted one, and so can
        anyone with its link. When the sign-in is relayed, your account id, username and profile
        URL go to the site that sent you, and that site keeps its own record from then on.
      </p>
      <h2>How long</h2>
      <p>
        A record is deleted 90 days after you remove it or it expires. Each relay log entry is
        deleted 90 days after the relay.
      </p>
      <h2>Removing a record</h2>
      <p>
        Remove it on the site that sent you, or sign in with that account through "Remove this
        connection" on the record's evidence page. You can also revoke this app's access in your
        account settings with the provider.
      </p>
      ${
        contact &&
        html`
          <h2>Contact</h2>
          <p><a href="mailto:${contact}">${contact}</a></p>
        `
      }
    `,
  );
}
