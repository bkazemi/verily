import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { generateSigningKey, signer } from '../src/server/signing.js';

/** Enough of an inline style to keep each property's value and priority. */
class Style {
  properties: Record<string, [string, string]> = {};

  getPropertyValue(name: string) {
    return this.properties[name]?.[0] ?? '';
  }

  getPropertyPriority(name: string) {
    return this.properties[name]?.[1] ?? '';
  }

  setProperty(name: string, value: string, priority = '') {
    this.properties[name] = [value, priority];
  }

  removeProperty(name: string) {
    delete this.properties[name];
  }
}

class Element {
  children: Element[] = [];
  private text = '';
  href = '';
  rel = '';
  target = '';
  title = '';
  className = '';
  shadowRoot?: Element;
  tagName = '';
  attributes: Record<string, string> = {};
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  id = '';
  type = '';
  open = false;

  find(tag: string): Element[] {
    return [
      ...(this.tagName === tag ? [this] : []),
      ...this.children.flatMap((child) => child.find(tag)),
      ...(this.shadowRoot?.find(tag) ?? []),
    ];
  }

  addEventListener(type: string, handler: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(handler);
  }

  /** Assignment replaces, as it does on a real element. */
  set onclick(handler: ((event: unknown) => unknown) | null) {
    this.listeners['click'] = handler ? [handler] : [];
  }

  get onclick(): ((event: unknown) => unknown) | null {
    return this.listeners['click']?.[0] ?? null;
  }

  removeEventListener() {}

  showModal() {
    this.open = true;
  }

  checked = false;
  disabled = false;

  /** As a real dialog does, closing fires `close` for whoever is listening. */
  close() {
    this.open = false;

    for (const handler of this.listeners['close'] ?? []) handler({});
  }

  /** Enough of a selector for the dialogs: a tag, optionally `:checked`. */
  querySelector(selector: string): Element | null {
    const [tag, state] = selector.split(':');

    return (
      this.all()
        .slice(1)
        .find((e) => e.tagName === tag && (state !== 'checked' || e.checked)) ?? null
    );
  }

  focus() {}

  /** Enough of a popover to say whether it is open, and of layout to be placed. */
  style: Record<string, string> = {};
  popoverOpen = false;

  showPopover() {
    this.popoverOpen = true;
  }

  hidePopover() {
    this.popoverOpen = false;
  }

  getBoundingClientRect() {
    return { top: 100, bottom: 120, left: 40, right: 140, width: 100, height: 20 };
  }

  /** The two selectors asked here: an open popover, and focus the keyboard put there. */
  keyboard = true;

  matches(selector: string) {
    return selector === ':popover-open' ? this.popoverOpen : this.keyboard;
  }

  /** What a browser's own check of a field would say, which a test may set. */
  valid = true;
  reported = 0;

  checkValidity() {
    return this.valid;
  }

  reportValidity() {
    this.reported += 1;

    return this.valid;
  }

  remove() {
    const siblings = this.parentNode?.children;

    if (siblings) siblings.splice(siblings.indexOf(this), 1);

    this.parentNode = undefined;
  }

  /** Puts elements in ahead of this one, where it sits. */
  before(...added: Element[]) {
    const siblings = this.parentNode!.children;

    for (const one of added) one.parentNode = this.parentNode;

    siblings.splice(siblings.indexOf(this), 0, ...added);
  }

  get nextSibling(): Element | undefined {
    const siblings = this.parentNode?.children ?? [];

    return siblings[siblings.indexOf(this) + 1];
  }

  /** Every element under this one, including through shadow roots. */
  all(): Element[] {
    return [this, ...this.children.flatMap((c) => c.all()), ...(this.shadowRoot?.all() ?? [])];
  }

  attachShadow() {
    this.shadowRoot = new Element();

    return this.shadowRoot;
  }

  parentNode?: Element;

  append(...children: Element[]) {
    for (const child of children) child.parentNode = this;

    this.children.push(...children);
  }

  setAttribute(name: string, value: string) {
    this.attributes[name] = value;
  }

  removeAttribute(name: string) {
    delete this.attributes[name];
  }

  links(): Element[] {
    return [
      ...(this.tagName === 'a' ? [this] : []),
      ...this.children.flatMap((c) => c.links()),
      ...(this.shadowRoot?.links() ?? []),
    ];
  }

  set textContent(value: string) {
    this.text = value;
    this.children = [];
  }

  get textContent(): string {
    if (this.tagName === 'style') return '';

    return (
      this.text +
      this.children.map((c) => c.textContent).join('') +
      (this.shadowRoot?.textContent ?? '')
    );
  }

  replaceChildren(...children: Element[]) {
    for (const child of this.children) child.parentNode = undefined;

    for (const child of children) child.parentNode = this;

    this.text = '';
    this.children = children;
  }
}

test('distributed badge renders current/expired/revoked evidence and fails closed on private or malformed results', async () => {
  const asset = await readFile(new URL('../dist/verily.js', import.meta.url), 'utf8');

  let fetches = 0;

  let evidence: Record<string, unknown> = {
    id: 'original',
    provider: 'github',
    providerName: 'GitHub',
    siteName: 'Example',
    verifierName: 'Self-hosted Example',
    local: { label: 'Original account', reference: 'member-1' },
    external: { id: '42', handle: '<Alice>', profileUrl: 'https://github.com/alice' },
    evidenceUrl: 'https://site.test/api/verily/connections/original',
    status: 'verified',
    visibility: 'public',
    authenticatedAt: 1,
    approvedAt: 1,
    expiresAt: Date.now() + 60000,
    attestations: {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [{ by: 'provider', method: 'oauth', confirmedAt: 1 }],
    },
  };

  const context = vm.createContext({
    URL,
    CSSStyleSheet: class {
      replaceSync() {}
    },
    location: { href: 'https://site.test/profile', origin: 'https://site.test' },
    innerWidth: 0,
    document: {
      documentElement: { style: new Style(), clientWidth: 0 },
      createElementNS: (_namespace: string, tag: string) => {
        const element = new Element();

        element.tagName = tag;

        return element;
      },
      createElement: (tag: string) => {
        const element = new Element();

        element.tagName = tag;

        return element;
      },
      createTextNode: (text: string) => {
        const el = new Element();

        el.textContent = text;

        return el;
      },
    },
    fetch: async () => {
      fetches += 1;

      return { ok: true, json: async () => evidence };
    },
  });

  vm.runInContext(asset, context);

  const client = context.Verily.init({ backendUrl: '/api/verily' }) as {
    mountBadge(
      element: Element,
      options: { connectionId: string; evidence?: unknown },
    ): Promise<void>;
  };

  const element = new Element();

  await client.mountBadge(element, { connectionId: 'copied-badge' });
  assert.ok(!element.textContent.includes('Account verification'));
  assert.equal(element.textContent, '@<Alice>');

  assert.match(
    element.links()[0]!.attributes['aria-label']!,
    /GitHub @<Alice>: Verified \| via: Self-hosted Example/,
  );

  assert.equal(element.links().length, 1);
  const logo = element.find('svg');

  assert.equal(logo.length, 2);
  assert.equal(logo[1]!.attributes['viewBox'], '0 0 16 16');
  assert.equal(logo[0]!.attributes['viewBox'], '-4 -4 264 264');

  assert.deepEqual(
    logo[0]!.find('path').map((path) => path.attributes['stroke']),
    ['#D3444C', '#149766'],
  );

  assert.ok(!element.textContent.includes('✓'));
  assert.equal(element.links().at(-1)!.href, 'https://site.test/api/verily/connections/original');

  // A refresh keeps the pill on screen while it asks, and finding the same evidence
  // leaves the very same nodes in place: a check nobody needed changes nothing.
  const drawn = element.links()[0]!;
  const refresh = client.mountBadge(element, { connectionId: 'original' });

  assert.equal(element.links()[0], drawn);
  assert.ok(!element.textContent.includes('Checking'));
  await refresh;
  assert.equal(element.links()[0], drawn);

  // Evidence handed over is drawn from what the caller already has, not fetched again.
  const seeded = new Element();
  const asked = fetches;

  await client.mountBadge(seeded, { connectionId: 'original', evidence });
  assert.equal(fetches, asked);
  assert.equal(seeded.textContent, '@<Alice>');
  assert.equal(seeded.links().length, 1);

  // A badge with nothing in hand draws the pill and its mark at once, claiming nothing,
  // and the answer fills that same pill in rather than replacing it.
  const cold = new Element();
  const checking = client.mountBadge(cold, { connectionId: 'original' });
  const frame = cold.find('a')[0]!;
  const mark = cold.find('svg')[0]!;

  assert.equal(frame.className, 'badge pending');
  assert.equal(mark.attributes['class'], 'mark pending');

  assert.deepEqual(
    mark.find('path').map((path) => path.attributes['stroke']),
    ['currentColor', 'currentColor'],
  );

  assert.equal(cold.textContent, '');
  await checking;
  assert.equal(cold.find('a')[0], frame);
  assert.equal(cold.find('svg')[0], mark);
  assert.equal(mark.attributes['class'], 'mark current');

  assert.deepEqual(
    mark.find('path').map((path) => path.attributes['stroke']),
    ['#D3444C', '#149766'],
  );

  assert.equal(cold.textContent, '@<Alice>');

  // Evidence that fails its own checks is not drawn, however it arrived.
  const refused = new Element();

  await client.mountBadge(refused, {
    connectionId: 'original',
    evidence: { ...evidence, expiresAt: 'tomorrow' },
  });

  assert.match(refused.textContent, /Unavailable/);

  // Its dash is drawn too, about the middle of the same box as the clock.
  const dash = refused.find('svg').at(-1)!;

  assert.equal(dash.attributes['class'], 'glyph dash');
  assert.equal(dash.attributes['viewBox'], '0 0 16 16');

  assert.deepEqual(
    dash.find('path').map((path) => path.attributes['d']),
    ['M4.4 8h7.2'],
  );

  assert.ok(!refused.textContent.includes('–'));
  assert.equal(refused.links().length, 0);

  evidence = { ...evidence, expiresAt: 1 };
  await client.mountBadge(element, { connectionId: 'original' });
  assert.match(element.textContent, /Expired/);
  assert.equal(element.find('svg').length, 3);

  // The clock is drawn, so it is centred by its own geometry and not by a font's.
  const clock = element.find('svg').at(-1)!;

  assert.equal(clock.attributes['class'], 'glyph clock');
  assert.equal(clock.attributes['viewBox'], '0 0 16 16');

  assert.deepEqual(
    clock.find('circle').map((c) => [c.attributes['cx'], c.attributes['cy']]),
    [['8', '8']],
  );

  assert.ok(!element.textContent.includes('◷'));

  assert.deepEqual(
    element
      .find('svg')[0]!
      .find('path')
      .map((path) => path.attributes['stroke']),
    ['#149766', '#D3444C'],
  );

  assert.equal(element.find('svg')[0]!.find('path')[1]!.attributes['stroke-dasharray'], '108 176');
  assert.equal(element.links()[0]!.children.at(-1)!.className, 'icon');

  // A proof nobody has been able to read lately is inside its approval, so it is unconfirmed.
  evidence = { ...evidence, status: 'unconfirmed', expiresAt: Date.now() + 60000 };
  await client.mountBadge(element, { connectionId: 'original' });
  assert.match(element.textContent, /Unconfirmed/);
  assert.ok(!element.textContent.includes('Expired'));

  // A key in the pill: its own mark, its fingerprint, and no @ in front of it.
  evidence = {
    ...evidence,
    status: 'verified',
    provider: 'openpgp',
    providerName: 'OpenPGP',
    external: {
      id: 'FPR',
      kind: 'key',
      handle: 'alice@example.test',
      profileUrl: 'https://k.test',
    },
  };

  await client.mountBadge(element, { connectionId: 'original' });

  const pill: string = element.textContent;

  // The address a reader knows, written as it is. An @ in front would read as
  // @alice@example.test, and it was never a handle to begin with.
  assert.equal(pill, 'alice@example.test');
  assert.ok(!pill.startsWith('@'));
  assert.ok(!pill.includes('OpenPGP'));
  assert.equal(element.find('svg').length, 2);
  assert.equal(element.find('svg')[1]!.attributes['class'], 'provider');

  evidence = {
    ...evidence,
    provider: 'github',
    providerName: 'GitHub',
    external: { id: '42', handle: '<Alice>', profileUrl: 'https://github.com/alice' },
    status: 'revoked',
    expiresAt: 1,
  };

  await client.mountBadge(element, { connectionId: 'original' });
  assert.match(element.textContent, /Revoked/);
  assert.equal(element.find('svg').at(-1)!.attributes['class'], 'glyph dash');
  assert.ok(!element.textContent.includes('–'));
  assert.equal(element.find('svg').length, 3);

  assert.deepEqual(
    element
      .find('svg')[0]!
      .find('path')
      .map((path) => path.attributes['stroke']),
    ['#149766', '#D3444C'],
  );

  assert.equal(element.find('svg')[0]!.find('path')[1]!.attributes['stroke-dasharray'], '108 176');
  assert.equal(element.links()[0]!.children.at(-1)!.className, 'icon');

  const declared = { by: 'backend', method: 'declared', confirmedAt: 1 };

  // A well-formed pair of attestations changes nothing about how the badge renders.
  evidence = {
    ...evidence,
    attestations: {
      local: declared,
      external: [
        {
          by: 'provider',
          method: 'gist',
          artifactUrl: 'https://gist.github.com/alice/abc',
          expect: 'verily-token',
          confirmedAt: 2,
        },
      ],
    },
  };

  await client.mountBadge(element, { connectionId: 'original' });
  assert.equal(element.links().length, 1);

  for (const changes of [
    { visibility: 'unlisted' },
    { external: { id: '42', handle: 'alice', profileUrl: 'javascript:alert(1)' } },
    { expiresAt: 'tomorrow' },
    // One side described and the other missing would let a renderer imply a method
    // for a side that never reported one.
    { attestations: undefined },
    { providerName: undefined },
    { attestations: { local: declared } },
    { attestations: { local: declared, external: [{ ...declared, by: 'nobody' }] } },
    // The first method is the one a record is judged by, so there must be one.
    { attestations: { local: declared, external: [] } },
    // An artifact url is rendered as a link, so only http(s) may ever reach an href.
    {
      attestations: {
        local: declared,
        external: [{ ...declared, by: 'provider', artifactUrl: 'javascript:alert(1)' }],
      },
    },
  ]) {
    const previous = evidence;

    evidence = { ...previous, ...changes };
    await client.mountBadge(element, { connectionId: 'original' });
    assert.match(element.textContent, /Unavailable/);
    assert.equal(element.links().length, 0);

    assert.deepEqual(
      element
        .find('svg')[0]!
        .find('path')
        .map((path) => path.attributes['stroke']),
      ['#149766', '#D3444C'],
    );

    assert.ok(!(element.textContent as string).includes('<Alice>'));
    evidence = previous;
  }
});

/**
 * Mounts a badge, clicks it, and returns the dialog it opened. Attestations vary per case
 * because how each side was established is the thing under test; everything else is fixed.
 */
async function renderDialog(
  attestations: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
  // the page's own inline styles, and the width of its scrollbar
  page: { properties?: Record<string, [string, string]>; scrollbar?: number } = {},
) {
  const asset = await readFile(new URL('../dist/verily.js', import.meta.url), 'utf8');

  const evidence = {
    id: 'c1',
    provider: 'github',
    providerName: 'GitHub',
    siteName: 'site.test',
    verifierName: 'verifier.test',
    local: {
      label: 'Alice',
      reference: 'site.test author',
      profileUrl: 'https://site.test/about/',
    },
    external: { id: '11813054', handle: 'alice', profileUrl: 'https://github.com/alice' },
    evidenceUrl: 'https://verifier.test/api/verily/connections/c1',
    status: 'verified',
    visibility: 'public',
    authenticatedAt: 1,
    approvedAt: 1,
    expiresAt: Date.now() + 60000,
    attestations,
    ...overrides,
  };

  const body = new Element();
  const root = { style: new Style(), clientWidth: 1000 - (page.scrollbar ?? 0) };

  root.style.properties = structuredClone(page.properties ?? {});

  const element = (tag: string) => {
    const created = new Element();

    created.tagName = tag;

    return created;
  };

  const context = vm.createContext({
    URL,
    Date,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    requestAnimationFrame: () => 0,
    clearInterval: () => {},
    CSSStyleSheet: class {
      replaceSync() {}
    },
    // The renderer branches on these, so the stub must satisfy instanceof.
    HTMLElement: { [Symbol.hasInstance]: (value: unknown) => value instanceof Element },
    HTMLAnchorElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'a',
    },
    HTMLDialogElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'dialog',
    },
    location: { href: 'https://site.test/profile', origin: 'https://site.test' },
    innerWidth: 1000,
    document: {
      documentElement: root,
      body,
      createElementNS: (_namespace: string, tag: string) => element(tag),
      createElement: element,
      createTextNode: (text: string) => {
        const created = new Element();

        created.textContent = text;

        return created;
      },
    },
    fetch: async () => ({ ok: true, json: async () => evidence }),
  });

  vm.runInContext(asset, context);

  const client = context.Verily.init({ backendUrl: 'https://verifier.test/api/verily' }) as {
    mountBadge(host: Element, options: { connectionId: string }): Promise<void>;
  };

  const host = new Element();

  await client.mountBadge(host, { connectionId: 'c1' });

  const pill = host.links()[0]!;
  const open = pill.listeners['click']?.[0];

  assert.ok(open, 'the badge opens the dialog on click');
  open({ button: 0, preventDefault() {} });

  const opened = body.all().find((found) => found.tagName === 'dialog')!;

  // The dialog is drawn from the record the pill holds before it is shown, so it opens
  // at its full size rather than growing out of a one-line placeholder.
  assert.ok(opened, 'a dialog is attached to the document');
  assert.ok(!opened.textContent.includes('Checking verification'));
  assert.match(opened.textContent, /Verification does not guarantee/);
  await new Promise((resolve) => setTimeout(resolve, 0));

  const dialog = body.all().find((found) => found.tagName === 'dialog')!;

  assert.ok(dialog, 'a dialog is attached to the document');

  return {
    dialog,
    root,
    cards: dialog.all().filter((found) => found.className.includes('account')),
  };
}

test('the evidence dialog stops the page scrolling until it closes', async () => {
  const before: Record<string, [string, string]> = {
    'overflow-x': ['hidden', ''],
    'scrollbar-gutter': ['stable', 'important'],
  };

  const { dialog, root } = await renderDialog(
    {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [
        {
          by: 'provider',
          method: 'gist',
          artifactUrl: 'https://gist.github.com/alice/abc',
          expect: 'verily-c1',
          confirmedAt: 2,
        },
      ],
    },
    {},
    { properties: before, scrollbar: 15 },
  );

  assert.deepEqual(root.style.properties, {
    'overflow-x': ['hidden', 'important'],
    'overflow-y': ['hidden', 'important'],
    'scrollbar-gutter': ['stable', 'important'],
  });

  dialog.close();

  // The page's own inline styles come back as they were, priority included.
  assert.deepEqual(root.style.properties, before);
});

test('the evidence dialog presents both sides of a link as parallel cards', async () => {
  const { dialog, cards } = await renderDialog({
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [
      {
        by: 'provider',
        method: 'gist',
        artifactUrl: 'https://gist.github.com/alice/abc',
        expect: 'verily-c1',
        confirmedAt: 2,
      },
    ],
  });

  // Both sides render as cards, so neither reads as a caption on the other.
  assert.equal(cards.length, 2);

  const [local, external] = cards as [Element, Element];

  // No kind was supplied, so the card names the site and asserts nothing more.
  assert.match(local.textContent, /site\.test/);
  assert.ok(!local.textContent.includes('Account on'));
  assert.match(local.textContent, /Alice/);
  // The site's own reference would only restate the heading and label.
  assert.ok(!local.textContent.includes('site.test author'));

  assert.match(external.textContent, /GitHub/);
  assert.match(external.textContent, /@alice/);
  assert.match(external.textContent, /11813054/);

  // The old caption assumed the local side was a person's account.
  assert.ok(!dialog.textContent.includes('For Alice on'));
  // The two cards are joined by a link mark, not by words.
  assert.ok(!dialog.textContent.includes('This verification links'));
  assert.equal(dialog.all().filter((e) => e.attributes['class'] === 'joiner').length, 1);

  // Each side says how it was established, on that side, with neither ranked.
  assert.match(local.textContent, /Stated by site\.test/);
  assert.match(external.textContent, /Published a proof on GitHub/);
  assert.ok(!local.textContent.includes('Published a proof'));
  assert.ok(!external.textContent.includes('Stated by'));

  // The proof explains the verified state, so it is read after that state, not before it.
  // The card is in three parts, which a grid lines up across neighbouring cards.
  assert.deepEqual(
    external.children.map((child) => child.className),
    ['identity', 'summary', 'rest'],
  );

  assert.deepEqual(
    external.children
      .flatMap((child) => (child.className === 'summary' ? [child] : child.children))
      .map((child) => child.className || child.tagName),
    ['h3', 'a', 'muted reference', 'summary', 'muted method', 'dl'],
  );

  // A published proof is reachable, so a reader can check it without trusting this backend.
  // The method's name is the link, and its title says where it leads and when it was read.
  const proof = external
    .links()
    .find((link) => link.textContent === 'Published a proof on GitHub')!;

  assert.equal(proof.href, 'https://gist.github.com/alice/abc');
  assert.match(proof.title, /^View the proof at gist\.github\.com \| Last checked /);

  // Every link out of the dialog opens beside it: the record is read against what it
  // links to, and following one in place would take the reader off the page.
  for (const link of dialog.links()) {
    assert.equal(link.target, '_blank');
    assert.equal(link.rel, 'noreferrer');
  }

  // Every time on the card sits in one table, so none of them read as prose.
  assert.deepEqual(
    external
      .find('dl')[0]!
      .children.filter((child) => child.tagName === 'dt')
      .map((child) => child.textContent),
    ['Approved', 'Valid until', 'Last checked'],
  );

  // The flattened sentence described one method for both sides and named neither.
  assert.ok(!dialog.textContent.includes('proved control of it with their provider'));
  assert.ok(!dialog.textContent.includes('does not check'));

  // Nothing below the cards may name a provider: a subject proved a second way gets a
  // second card, and everything under them has to still read correctly when it does.
  const footer = dialog.all().find((found) => found.className === 'muted explanation')!;

  assert.ok(footer, 'the cards are followed by a footer');
  assert.ok(!footer.textContent.includes('GitHub'));
  assert.ok(!footer.textContent.includes('alice'));
  assert.ok(!footer.textContent.includes('site.test'));
});

test('an unrecognised method is omitted rather than described, and oauth offers no proof link', async () => {
  const unknown = await renderDialog({
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [{ by: 'provider', method: 'telepathy', confirmedAt: 2 }],
  });

  assert.match(unknown.dialog.textContent, /Stated by site\.test/);

  // Nothing is claimed about a method this renderer does not understand.
  assert.ok(!unknown.dialog.textContent.includes('telepathy'));
  assert.ok(!unknown.dialog.links().some((link) => link.title.startsWith('View the proof')));

  // oauth leaves no public artifact, so it is named without offering a link to open.
  const signedIn = await renderDialog({
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [{ by: 'provider', method: 'oauth', confirmedAt: 2 }],
  });

  assert.match(signedIn.dialog.textContent, /Signed in with GitHub/);
  assert.ok(!signedIn.dialog.links().some((link) => link.title.startsWith('View the proof')));
  assert.ok(!signedIn.dialog.textContent.includes('last checked'));
  // a sign-in on the day it was approved shows only the approval date
  assert.ok(!signedIn.dialog.textContent.includes('Authenticated'));

  // renewed later by another method, the sign-in date is shown apart
  const renewed = await renderDialog(
    {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [{ by: 'provider', method: 'oauth', confirmedAt: 2 }],
    },
    { approvedAt: 1 + 40 * 86400000 },
  );

  assert.match(renewed.dialog.textContent, /Authenticated/);
});

test('a proof gone unread reads as unconfirmed, not as an approval that ran out', async () => {
  const attestations = {
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [
      {
        by: 'provider',
        method: 'gist',
        artifactUrl: 'https://gist.github.com/alice/abc',
        confirmedAt: 1,
      },
    ],
  };

  const stale = await renderDialog(attestations, { status: 'unconfirmed' });

  assert.match(stale.dialog.textContent, /Unconfirmed/);
  assert.ok(!stale.dialog.textContent.includes('Expired'));

  // The approval itself is untouched, so the record still reads forward to its own end.
  assert.match(stale.dialog.textContent, /Valid until/);

  // The proof is still linked: an unread proof is not a withdrawn one.
  assert.ok(stale.dialog.links().some((link) => link.title.startsWith('View the proof')));
  assert.match(stale.dialog.textContent, /Last checked/);

  const lapsed = await renderDialog(attestations, { status: 'expired', expiresAt: 1 });

  assert.match(lapsed.dialog.textContent, /Expired on/);
  assert.ok(!lapsed.dialog.textContent.includes('Unconfirmed'));
});

test('a key is named by its fingerprint, with no @ and the provider written once', async () => {
  const fingerprint = '05975AC2F819C57438C06248E7E21D206C283B44';

  const { cards } = await renderDialog(
    {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [
        {
          by: 'provider',
          method: 'signature',
          artifactUrl: 'https://verifier.test/api/verily/connections/c1/proof',
          hosted: true,
          confirmedAt: 2,
        },
      ],
    },
    {
      provider: 'openpgp',
      providerName: 'OpenPGP',
      external: {
        id: fingerprint,
        kind: 'key',
        handle: 'alice@example.test',
        profileUrl: 'https://keys.example/search',
      },
    },
  );

  const external = cards[1]!;

  // The address the key signed for, above the fingerprint that is the actual identity.
  assert.match(external.textContent, /alice@example\.test/);
  assert.match(external.textContent, new RegExp(fingerprint));

  // No @ in front of it: it is not a handle, and @alice@example.test is not a name.
  assert.ok(!external.textContent.includes('@alice'));

  // The heading carries a mark and the name. It used to carry the name twice, because the
  // mark fell back to writing it whenever a provider had none of its own.
  const heading = external.find('h3')[0]!;

  assert.equal(heading.textContent, 'OpenPGP');
  assert.equal(external.textContent.split('OpenPGP').length - 1, 1);
  assert.equal(heading.find('svg')[0]!.attributes['class'], 'provider');
  assert.match(external.textContent, /Proved with a signature/);
});

test('an account still reads as a handle, and its provider mark is still drawn', async () => {
  const { cards } = await renderDialog({
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [{ by: 'provider', method: 'oauth', confirmedAt: 2 }],
  });

  const heading = cards[1]!.find('h3')[0]!;

  assert.match(cards[1]!.textContent, /@alice/);
  assert.equal(heading.textContent, 'GitHub');
  assert.equal(heading.find('svg').length, 1);
});

test('methods after the first sit beneath it, each with its own proof', async () => {
  const { cards } = await renderDialog({
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [
      { by: 'provider', method: 'oauth', confirmedAt: 2 },
      {
        by: 'provider',
        method: 'backlink',
        artifactUrl: 'https://github.com/alice',
        confirmedAt: 3,
      },
    ],
  });

  const text = cards[1]!.textContent;

  const additional = cards[1]!
    .all()
    .filter((found) => found.className.includes('additional'))
    .map((line) => line.textContent);

  assert.match(text, /Signed in with GitHub\+ Linked back to site\.test/);
  assert.deepEqual(additional, ['+ Linked back to site.test']);

  // Each proof is named by its own link, so two on one card cannot be mistaken for each other.
  const backlink = cards[1]!
    .links()
    .find((link) => link.textContent === 'Linked back to site.test')!;

  assert.equal(backlink.href, 'https://github.com/alice');
  assert.match(backlink.title, /^View the proof at github\.com \| Last checked /);

  // The method is named in words, never by the markup it happens to use.
  assert.ok(!text.includes('rel='));
});

test('a page read by a link back is a record the badge will show', async () => {
  const { cards } = await renderDialog(
    {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [
        {
          by: 'provider',
          method: 'backlink',
          artifactUrl: 'https://example.test/about',
          confirmedAt: 2,
        },
      ],
    },
    {
      provider: 'link',
      providerName: 'Web',
      external: {
        id: 'https://example.test/about',
        kind: 'page',
        handle: 'example.test/about',
        profileUrl: 'https://example.test/about',
      },
    },
  );

  assert.match(cards[1]!.textContent, /example\.test\/about/);
  assert.ok(!cards[1]!.textContent.includes('@example'));
  // A link-back provider the site named itself still gets the globe.
  assert.ok(globeIn(cards[1]!));
});

test('a mailbox is named by its address alone, unlinked, under an envelope', async () => {
  const { cards } = await renderDialog(
    {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [{ by: 'provider', method: 'code', confirmedAt: 2 }],
    },
    {
      provider: 'email',
      providerName: 'Email',
      external: {
        id: 'alice@example.test',
        kind: 'mailbox',
        handle: 'alice@example.test',
        profileUrl: 'mailto:alice@example.test',
      },
    },
  );

  const external = cards[1]!;

  // The address is the whole name: no @ in front of it, and not repeated as an identifier.
  assert.ok(!external.textContent.includes('@alice'));
  assert.equal(external.textContent.split('alice@example.test').length - 1, 1);

  // A mailto: address shows a reader nothing, so the name links nowhere.
  assert.ok(!external.links().some((link) => link.href.startsWith('mailto:')));
  assert.equal(external.find('strong')[0]!.textContent, 'alice@example.test');
  assert.ok(external.all().some((e) => e.attributes.d === 'M2 3.5h12v9H2z'));
  assert.match(external.textContent, /Entered a code sent to this address/);
});

test('a record whose mailbox is anything but a mailto: address is not drawn', async () => {
  const { cards } = await renderDialog(
    {
      local: { by: 'backend', method: 'declared', confirmedAt: 1 },
      external: [{ by: 'provider', method: 'code', confirmedAt: 2 }],
    },
    {
      provider: 'email',
      providerName: 'Email',
      external: {
        id: 'alice@example.test',
        kind: 'mailbox',
        handle: 'alice@example.test',
        profileUrl: 'javascript:alert(1)',
      },
    },
  ).catch(() => ({ cards: [] }));

  assert.equal(cards.length, 0);
});

test('a mailed code is asked for in two steps, and a wrong one says so', async () => {
  const sent: string[] = [];

  const step = (code: Record<string, unknown>) => ({
    id: 'f1',
    phase: 'pending',
    provider: { id: 'email', name: 'Email', method: 'code' },
    note: "We'll email this address to confirm it's yours.",
    code: { field: 'Your email address', input: 'email', ...code },
  });

  const { dialog, press } = await connectHarness(async (path, body) => {
    if (path === '/methods')
      return {
        ...connectMethods,
        methods: [{ provider: 'email', method: 'code', name: 'Email', action: 'Continue' }],
      };

    if (path === '/sessions') return step({});

    sent.push(JSON.parse(body!).artifact);

    if (sent.length === 1) return step({ sentTo: 'alice@example.test', triesLeft: 5 });

    if (sent.length === 2) return step({ sentTo: 'alice@example.test', wrong: true, triesLeft: 4 });

    return {
      ...approvalView,
      provider: { id: 'email', name: 'Email', method: 'code' },
      external: {
        id: 'alice@example.test',
        kind: 'mailbox',
        handle: 'alice@example.test',
        profileUrl: 'mailto:alice@example.test',
      },
    };
  });

  const input = () => dialog.find('input')[0] as Element & { value: string };

  await press('Continue');
  assert.equal(input().type, 'email');
  assert.match(dialog.textContent, /Your email address/);
  assert.match(dialog.textContent, /We'll email this address to confirm it's yours/);

  // Nothing typed, nothing asked.
  input().value = '';
  await press('Send the email');
  assert.deepEqual(sent, []);

  // Nor is an address the browser itself would turn down, which it says in its own words.
  input().value = 'alice';
  input().valid = false;
  await press('Send the email');
  assert.deepEqual(sent, []);
  // Told both times: once for the empty field, once for this.
  assert.equal(input().reported, 2);

  input().value = 'alice@example.test';
  input().valid = true;
  await press('Send the email');
  assert.match(dialog.textContent, /A message was sent to alice@example\.test/);
  assert.ok(!dialog.textContent.includes('did not match'));

  input().value = 'AAAA-AAAA';
  await press('Check my code');
  assert.match(dialog.textContent, /did not match\. 4 tries are left/);

  input().value = 'K7QM-2XPD';
  await press('Check my code');
  assert.deepEqual(sent, ['alice@example.test', 'AAAA-AAAA', 'K7QM-2XPD']);
  assert.match(dialog.textContent, /Confirm connection/);
  assert.ok(!dialog.textContent.includes('@alice'));

  // The footer's logotype is the dialog's own link, so only what the steps drew is counted.
  assert.deepEqual(
    dialog
      .all()
      .find((e) => e.className === 'steps')!
      .links(),
    [],
  );
});

test('the dialog moves on when the button in the message is pressed, and not before', async () => {
  let pressed = false;

  const waiting = {
    id: 'f1',
    phase: 'pending',
    provider: { id: 'email', name: 'Email', method: 'code' },
    code: { field: 'Your email address', input: 'email', sentTo: 'alice@example.test' },
  };

  const { dialog, polls, press, settle } = await connectHarness(async (path) => {
    if (path === '/methods')
      return {
        ...connectMethods,
        methods: [{ provider: 'email', method: 'code', name: 'Email', action: 'Continue' }],
      };

    if (path === '/sessions' || !pressed) return waiting;

    return {
      ...approvalView,
      provider: { id: 'email', name: 'Email', method: 'code' },
      external: {
        id: 'alice@example.test',
        kind: 'mailbox',
        handle: 'alice@example.test',
        profileUrl: 'mailto:alice@example.test',
      },
    };
  });

  await press('Continue');
  assert.match(dialog.textContent, /Press the button in it, or enter its code here/);

  // Still waiting: what the holder has typed so far is left where it is.
  const input = dialog.find('input')[0] as Element & { value: string };

  input.value = 'K7Q';
  await polls.at(-1)!();
  await settle();
  assert.equal(dialog.find('input')[0], input);
  assert.equal(input.value, 'K7Q');

  pressed = true;
  await polls.at(-1)!();
  await settle();
  assert.match(dialog.textContent, /Confirm connection/);
});

/** Whether an element draws the globe: its equator is the one line only the globe has. */
function globeIn(element: Element): boolean {
  return element.all().some((e) => e.tagName === 'path' && e.attributes.d === 'M1.5 8h13');
}

test('the version stamped on a record is the one the package ships', async () => {
  const { version } = await import('../src/version.js');
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

  assert.equal(version, `v${manifest.version}`);
});

test('the dialog shows the full version beside the logotype, as text', async () => {
  const { version } = await import('../src/version.js');

  const { dialog } = await connectHarness(async (path) =>
    path === '/methods' ? connectMethods : approvalView,
  );

  const footer = dialog.all().find((e) => e.tagName === 'footer')!;

  assert.equal(footer.all().find((e) => e.tagName === 'span')!.textContent, version);
});

test('the logotype under a dialog links out to the project, and the version stays text', async () => {
  const { dialog } = await connectHarness(async (path) =>
    path === '/methods' ? connectMethods : approvalView,
  );

  const footer = dialog.all().find((e) => e.tagName === 'footer')!;
  const link = footer.all().find((e) => e.tagName === 'a')!;

  assert.equal(link.href, 'https://github.com/bkazemi/verily');
  assert.equal(link.target, '_blank');
  assert.equal(link.rel, 'noreferrer');
  assert.ok(link.all().some((e) => e.tagName === 'svg'));
  assert.ok(!link.all().some((e) => e.tagName === 'span'));
});

/**
 * The connect dialog over a scripted backend. Each request is answered by `answer`, which
 * may hold one back to model a slow server; the sign-in poll is fired by hand.
 */
async function connectHarness(answer: (path: string, body?: string) => Promise<unknown>) {
  const asset = await readFile(new URL('../dist/verily.js', import.meta.url), 'utf8');
  const body = new Element();
  const polls: (() => Promise<void>)[] = [];

  const element = (tag: string) => {
    const created = new Element();

    created.tagName = tag;

    return created;
  };

  const context = vm.createContext({
    URL,
    Date,
    Promise,
    setTimeout,
    clearTimeout,
    setInterval: (handler: () => Promise<void>) => polls.push(handler),
    clearInterval: () => {},
    CSSStyleSheet: class {
      replaceSync() {}
    },
    HTMLElement: { [Symbol.hasInstance]: (value: unknown) => value instanceof Element },
    HTMLAnchorElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'a',
    },
    HTMLTextAreaElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'textarea',
    },
    HTMLDialogElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'dialog',
    },
    location: { href: 'https://site.test/settings', origin: 'https://site.test' },
    window: {
      open: () => ({
        closed: false,
        location: { href: '' },
        close() {
          this.closed = true;
        },
      }),
    },
    innerWidth: 0,
    document: {
      documentElement: { style: new Style(), clientWidth: 0 },
      body,
      createElementNS: (_namespace: string, tag: string) => element(tag),
      createElement: element,
      createTextNode: (text: string) => {
        const node = new Element();

        node.textContent = text;

        return node;
      },
    },
    fetch: async (url: string, init?: { body?: string }) => {
      const data = await answer(new URL(url).pathname.replace('/api/verily', ''), init?.body);

      return { ok: true, json: async () => data };
    },
  });

  vm.runInContext(asset, context);

  const client = context.Verily.init({ backendUrl: '/api/verily' }) as {
    openConnect(opener: Element): Promise<{ outcome: string; connectionId?: string }>;
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const result = client.openConnect(new Element());

  await settle();

  const dialog = body.find('dialog')[0]!;

  const press = async (label: string) => {
    const button = dialog.all().find((e) => e.tagName === 'button' && e.textContent === label);

    assert.ok(button, `no ${label} button`);
    await button.onclick?.({});
    await settle();
  };

  return { dialog, polls, press, result, settle };
}

const connectMethods = {
  siteName: 'Site',
  verifierName: 'site.test',
  local: { heading: 'Site', value: 'Alice' },
  methods: [{ provider: 'github', method: 'oauth', name: 'GitHub', action: 'Sign in with GitHub' }],
};

const approvalView = {
  id: 'f1',
  phase: 'approval',
  provider: { id: 'github', name: 'GitHub', method: 'oauth' },
  local: { heading: 'Site', value: 'Alice' },
  external: { id: '42', handle: 'alice', profileUrl: 'https://github.com/alice' },
};

test('a sign-in answer that arrives after the holder cancelled does not bring the flow back', async () => {
  let late!: (value: unknown) => void;

  const { dialog, polls, press, settle } = await connectHarness(async (path) => {
    if (path === '/methods') return connectMethods;

    if (path === '/sessions')
      return {
        id: 'f1',
        phase: 'pending',
        provider: { id: 'github', name: 'GitHub', method: 'oauth' },
        authorizationUrl: 'https://github.test/authorize',
      };

    return new Promise((resolve) => (late = resolve));
  });

  await press('Sign in with GitHub');
  assert.match(dialog.textContent, /Continue in the GitHub window/);

  // The poll asks, the holder cancels, and only then does the answer come back.
  const polled = polls.at(-1)!();

  await press('Cancel');
  late(approvalView);
  await polled;
  await settle();

  assert.match(dialog.textContent, /Sign in with GitHub/);
  assert.doesNotMatch(dialog.textContent, /Confirm connection/);
});

test('closing the dialog while an approval is out still reports the connection it made', async () => {
  let approved!: (value: unknown) => void;

  const { dialog, press, result } = await connectHarness(async (path) => {
    if (path === '/methods') return connectMethods;

    if (path === '/sessions') return approvalView;

    return new Promise((resolve) => (approved = resolve));
  });

  await press('Sign in with GitHub');
  const confirming = press('Confirm connection');

  dialog.close();
  approved({ outcome: 'complete', connectionId: 'c9' });
  await confirming;

  assert.deepEqual({ ...(await result) }, { outcome: 'complete', connectionId: 'c9' });
});

test('a holder with one visibility to choose is shown it, not offered a choice, and it is what is sent', async () => {
  for (const only of ['public', 'unlisted'] as const) {
    const sent: string[] = [];

    const { dialog, press } = await connectHarness(async (path, body) => {
      if (path === '/methods') return connectMethods;

      if (path === '/sessions') return { ...approvalView, visibilities: [only] };

      sent.push(body!);

      return { outcome: 'complete', connectionId: 'c9' };
    });

    await press('Sign in with GitHub');

    assert.equal(dialog.all().filter((e) => e.tagName === 'input').length, 0);

    assert.match(
      dialog.textContent,
      only === 'public' ? /Public: anyone/ : /Unlisted: only people/,
    );

    assert.doesNotMatch(dialog.textContent, only === 'public' ? /Unlisted/ : /Public/);

    await press('Confirm connection');
    assert.equal(JSON.parse(sent[0]!).visibility, only);
  }

  // Told of both, or told nothing by an older backend, it offers the choice as before.
  for (const visibilities of [['unlisted', 'public'], undefined]) {
    const { dialog, press } = await connectHarness(async (path) => {
      if (path === '/methods') return connectMethods;

      return { ...approvalView, ...(visibilities ? { visibilities } : {}) };
    });

    await press('Sign in with GitHub');
    assert.equal(dialog.all().filter((e) => e.tagName === 'input').length, 2);
  }
});

test('cancel cannot race a confirmation that is still out', async () => {
  const answers: ((value: unknown) => void)[] = [];

  const { dialog, press, result } = await connectHarness(async (path) => {
    if (path === '/methods') return connectMethods;

    if (path === '/sessions') return approvalView;

    return new Promise((resolve) => answers.push(resolve));
  });

  await press('Sign in with GitHub');
  const confirming = press('Confirm connection');
  const cancel = dialog.all().find((e) => e.tagName === 'button' && e.textContent === 'Cancel')!;

  // Both decisions are held while one is out, and a click on the other sends nothing.
  assert.equal(cancel.disabled, true);
  await press('Cancel');
  assert.equal(answers.length, 1);

  dialog.close();
  answers[0]!({ outcome: 'complete', connectionId: 'c9' });
  await confirming;

  assert.deepEqual({ ...(await result) }, { outcome: 'complete', connectionId: 'c9' });
});

test('a link-back method is marked with the globe, and GitHub keeps its own mark', async () => {
  const { dialog, press } = await connectHarness(async () => ({
    ...connectMethods,
    methods: [
      { provider: 'link', method: 'backlink', name: 'your website', action: 'Link back' },
      { provider: 'github', method: 'oauth', name: 'GitHub', action: 'Sign in with GitHub' },
      { provider: 'github', method: 'backlink', name: 'GitHub', action: 'Link back from GitHub' },
    ],
  }));

  const choice = (label: string) =>
    dialog.all().find((e) => e.tagName === 'button' && e.textContent.includes(label))!;

  assert.ok(globeIn(choice('Link back')));
  await press('GitHub2 ways ›');
  assert.ok(!globeIn(choice('Link back from GitHub')));
});

test('a refused proof is shown on the step it was handed back at, still filled in', async () => {
  const { dialog } = await connectHarness(async (path) => {
    if (path === '/methods')
      return {
        ...connectMethods,
        methods: [
          { provider: 'github', method: 'gist', name: 'GitHub', action: 'Publish a proof' },
        ],
      };

    return {
      id: 'f1',
      phase: 'pending',
      provider: { id: 'github', name: 'GitHub', method: 'gist' },
      artifact: 'location',
      field: 'Address of your published proof',
      instructions: [{ code: 'Verily proof' }],
      suggested: 'https://gist.github.com/alice/1',
      refused: 'That did not check out: Line not found. 4 tries are left.',
    };
  });

  await dialog
    .all()
    .find((e) => e.tagName === 'button' && e.textContent.includes('Publish a proof'))!
    .onclick?.({});

  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.match(dialog.textContent, /That did not check out: Line not found\. 4 tries are left\./);

  assert.equal(
    (dialog.all().find((e) => e.tagName === 'input') as unknown as { value: string }).value,
    'https://gist.github.com/alice/1',
  );
});

test('a link in the instructions opens in a new tab, and only if it is http(s)', async () => {
  const { dialog } = await connectHarness(async (path) => {
    if (path === '/methods')
      return {
        ...connectMethods,
        methods: [
          { provider: 'github', method: 'gist', name: 'GitHub', action: 'Publish a proof' },
        ],
      };

    return {
      id: 'f1',
      phase: 'pending',
      provider: { id: 'github', name: 'GitHub', method: 'gist' },
      artifact: 'location',
      field: 'Address of your published proof',
      instructions: [
        [
          'Publish at ',
          { text: 'gist.github.com', href: 'https://gist.github.com/' },
          ' or ',
          { text: 'here', href: 'javascript:alert(1)' },
          '.',
        ],
        { code: 'Verily proof' },
      ],
    };
  });

  await dialog
    .all()
    .find((e) => e.tagName === 'button' && e.textContent.includes('Publish a proof'))!
    .onclick?.({});

  await new Promise((resolve) => setTimeout(resolve, 0));

  // Within the steps: the footer's logotype is a link of the dialog's own.
  const links = dialog
    .all()
    .find((e) => e.className === 'steps')!
    .links();

  assert.equal(links.length, 1);
  assert.equal(links[0]!.href, 'https://gist.github.com/');
  assert.equal(links[0]!.target, '_blank');
  assert.equal(links[0]!.textContent, 'gist.github.com');
  assert.match(dialog.textContent, /Publish at gist\.github\.com or here\./);
});

/**
 * What a host's pill itself says. A short pill of several accounts also holds a panel,
 * shut until a pointer rests on the pill, and the panel's words are not the pill's.
 */
const pillText = (host: Element) =>
  host.all().find((e) => e.className.split(' ').includes('badge'))!.textContent;

/**
 * What a card says after its verifier: the pill's words, and a warning sign where the pill
 * has one. A signature that checked out and one not yet checked say the same word, and
 * only the sign tells them apart.
 */
const beside = (card: Element) => {
  const words = card.textContent.match(/via: verifier\.test([^A-Z]*)/)![1]!;

  return card.all().some((found) => found.className === 'caution') ? `${words} ⚠` : words;
};

/** A page with the badge script loaded, answering each connection id from `served`. */
async function groupHarness(
  served: Record<string, unknown>,
  hold?: () => Promise<void>,
  /** Stands in for the page's timers, where a test cannot wait out a real one. */
  timer: typeof setTimeout = setTimeout,
) {
  const asset = await readFile(new URL('../dist/verily.js', import.meta.url), 'utf8');
  const body = new Element();
  const asked: string[] = [];
  const urls: string[] = [];
  /** What each request that carried a body said, in the order they were sent. */
  const sent: Record<string, string>[] = [];
  const defined: Record<string, new () => Element> = {};
  const polls: (() => void)[] = [];
  /** What the window is being listened to for, as type and handler. */
  const heard: [string, unknown][] = [];
  let early: Record<string, unknown> = {};

  /** Enough of an element for the badge's own class to extend and be constructed. */
  class Host extends Element {
    isConnected = true;

    constructor() {
      super();
      // An upgraded element already carries whatever the page assigned to it.
      Object.assign(this, early);
    }

    getAttribute(name: string) {
      return this.attributes[name] ?? null;
    }

    dispatched: { type: string; detail: unknown }[] = [];

    dispatchEvent(event: { type: string; detail: unknown }) {
      this.dispatched.push(event);
    }
  }

  const element = (tag: string) => {
    const created = new Element();

    created.tagName = tag;

    return created;
  };

  const context = vm.createContext({
    URL,
    Date,
    Promise,
    setTimeout: timer,
    clearTimeout,
    requestAnimationFrame: () => 0,
    // The window a pill's panel is kept inside, and what it listens to while open.
    innerWidth: 1000,
    innerHeight: 800,
    // As a window does, the same handler for the same event is kept once however often added.
    addEventListener: (type: string, handler: unknown) => {
      if (!heard.some(([t, h]) => t === type && h === handler)) heard.push([type, handler]);
    },
    removeEventListener: (type: string, handler: unknown) => {
      const at = heard.findIndex(([t, h]) => t === type && h === handler);

      if (at >= 0) heard.splice(at, 1);
    },
    // Kept, so a test can run a dialog's periodic check when it chooses to.
    setInterval: (handler: () => void) => polls.push(handler),
    clearInterval: () => {},
    CSSStyleSheet: class {
      replaceSync() {}
    },
    Object,
    queueMicrotask,
    HTMLElement: Host,
    CustomEvent: class {
      detail: unknown;

      constructor(
        readonly type: string,
        init: { detail: unknown },
      ) {
        this.detail = init.detail;
      }
    },
    customElements: {
      get: (name: string) => defined[name],
      define: (name: string, constructor: new () => Element) => (defined[name] = constructor),
    },
    HTMLAnchorElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'a',
    },
    HTMLDialogElement: {
      [Symbol.hasInstance]: (value: unknown) => (value as Element)?.tagName === 'dialog',
    },
    location: { href: 'https://site.test/profile', origin: 'https://site.test' },
    document: {
      documentElement: { style: new Style(), clientWidth: 0 },
      body,
      createElementNS: (_namespace: string, tag: string) => element(tag),
      createElement: element,
      createTextNode: (text: string) => {
        const created = new Element();

        created.textContent = text;

        return created;
      },
    },
    // What checking a signed record needs of a browser. The byte arrays are this
    // process's own, as its crypto and its text encoder hand back, so OpenPGP.js is given
    // one kind of them as it would be on a page.
    crypto,
    Uint8Array,
    ArrayBuffer,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    fetch: async (url: string, init?: { body?: string }) => {
      const id = new URL(url).pathname.split('/').at(-1)!;

      asked.push(id);
      urls.push(String(url));

      if (init?.body) sent.push(JSON.parse(init.body) as Record<string, string>);

      // Held back on request, to model an answer that arrives after the page has moved on.
      await hold?.();

      return {
        ok: id in served,
        json: async () => served[id],
        // A signed record is served as the text it is.
        text: async () => served[id],
        headers: { get: () => null },
      };
    },
  });

  // A page's own name for itself, by which OpenPGP.js finds the crypto it is given.
  vm.runInContext('globalThis.self = globalThis', context);
  vm.runInContext(asset, context);

  const verily = context.Verily as {
    init(options: { backendUrl: string }): {
      mountBadges(
        host: Element,
        options: { connectionIds: string[]; stacked?: boolean; peek?: boolean },
      ): Promise<void>;
    };
    presentConnections(host: Element, records: unknown, arrangement?: object): void;
  };

  /** Opens the dialog from a host's pill and returns its account cards, in order. */
  const cards = async (host: Element) => {
    const pill = [...host.find('a'), ...host.find('button')][0]!;

    pill.listeners['click']![0]!({ button: 0, preventDefault() {} });
    await new Promise((resolve) => setTimeout(resolve, 0));

    const dialog = body.all().find((found) => found.tagName === 'dialog')!;

    return { dialog, cards: dialog.all().filter((found) => found.className.includes('account')) };
  };

  /** Constructs an element as an upgrade does: over properties the page set beforehand. */
  const upgrade = (name: string, assigned: Record<string, unknown>) => {
    early = assigned;

    try {
      return new defined[name]!();
    } finally {
      early = {};
    }
  };

  /** Makes the window this tall, as a reader resizing it would. */
  const resize = (height: number) => {
    (context as { innerHeight: number }).innerHeight = height;
  };

  return { verily, asked, urls, sent, cards, defined, polls, upgrade, body, heard, resize };
}

/** One of a subject's linked accounts, as evidence. */
const linked = (id: string, handle: string, connectedAt: number, overrides: object = {}) => ({
  id,
  provider: 'github',
  providerName: 'GitHub',
  siteName: 'site.test',
  verifierName: 'verifier.test',
  local: { label: 'Alice', reference: 'member-1' },
  external: { id: `ext-${id}`, handle, profileUrl: `https://github.com/${handle}` },
  evidenceUrl: `https://verifier.test/api/verily/connections/${id}`,
  status: 'verified',
  visibility: 'public',
  connectedAt,
  authenticatedAt: 900,
  approvedAt: 900,
  expiresAt: Date.now() + 60000,
  attestations: {
    local: { by: 'backend', method: 'declared', confirmedAt: 1 },
    external: [{ by: 'provider', method: 'oauth', confirmedAt: 1 }],
  },
  ...overrides,
});

test('a backend at the root of its origin is asked at its own paths', async () => {
  const { verily, urls } = await groupHarness({ first: linked('first', 'alice', 100) });

  // Written with a slash or without, the origin is the whole base: nothing sits under `//`.
  for (const backendUrl of ['https://verifier.test', 'https://verifier.test/']) {
    urls.length = 0;
    await verily.init({ backendUrl }).mountBadges(new Element(), { connectionIds: ['first'] });
    assert.deepEqual(urls, ['https://verifier.test/connections/first?format=json'], backendUrl);
  }
});

test('several accounts of one subject are one pill: the first connected, then how many more', async () => {
  const { verily, cards } = await groupHarness({
    // Listed out of order, and all renewed at the same moment since.
    third: linked('third', 'carol', 300),
    first: linked('first', 'alice', 100),
    second: linked('second', 'bob', 200),
  });

  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();

  await client.mountBadges(host, { connectionIds: ['third', 'first', 'second', 'missing'] });

  // One mark, the first connected account, and the rest as a number. The id that could
  // not be read is left out and takes nothing else down with it.
  assert.equal(pillText(host), '@alice+2');
  assert.equal(host.links().length, 1);

  // Its link is to all of the subject's accounts, which is what a plain click opens.
  assert.equal(
    host.links()[0]!.href,
    'https://verifier.test/api/verily/published?site=site.test&reference=member-1',
  );

  // Read aloud, the pill names the accounts its number stands for.
  assert.match(
    host.links()[0]!.attributes['aria-label']!,
    /GitHub @alice, GitHub @bob, GitHub @carol: Verified/,
  );

  // The one dialog: the subject once, then each account in the order it was connected.
  const opened = await cards(host);

  assert.equal(opened.cards.length, 4);
  assert.match(opened.cards[0]!.textContent, /Alice/);

  assert.deepEqual(
    opened.cards.slice(1).map((card) => card.textContent.match(/@(alice|bob|carol|dave)/)![1]),
    ['alice', 'bob', 'carol'],
  );

  assert.equal(opened.dialog.textContent.match(/Verification does not guarantee/g)!.length, 1);
});

test('a stacked pill names each verified account on a row of its own, and counts past four', async () => {
  const records = Object.fromEntries(
    ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'].map((name, at) => [
      name,
      linked(name, name, 100 * (at + 1), at === 2 ? { status: 'expired', expiresAt: 1 } : {}),
    ]),
  );

  const { verily, cards } = await groupHarness(records);
  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();
  const connectionIds = Object.keys(records).reverse();

  await client.mountBadges(host, { connectionIds, stacked: true });

  const rows = () => host.all().filter((e) => e.className.split(' ').includes('row'));

  // Four rows in the order they were connected, the lapsed one passed over, then the rest.
  assert.deepEqual(
    rows().map((row) => row.textContent),
    ['@alice', '@bob', '@dave', '@erin', '+1 more'],
  );

  // Still one pill and one thing to press, which says all of it to a screen reader.
  assert.equal(host.links().length, 1);
  assert.match(host.links()[0]!.className, /stacked/);

  assert.match(
    host.links()[0]!.attributes['aria-label']!,
    /GitHub @alice, GitHub @bob, GitHub @dave, GitHub @erin and 1 more: Verified/,
  );

  // And one dialog, with every account in it, the lapsed one included.
  assert.equal((await cards(host)).cards.length, 7);

  // Asked for again without it, the same host goes back to the short pill.
  await client.mountBadges(host, { connectionIds });
  assert.equal(pillText(host), '@alice+4');
  assert.ok(!host.links()[0]!.className.includes('stacked'));
});

/** The panel a short pill of several accounts opens beside itself, if it has one. */
const panelOf = (host: Element) => host.all().find((e) => e.className === 'peek');

test('a short pill of several accounts opens a panel naming them while a mouse rests on it', async () => {
  const records = Object.fromEntries(
    ['alice', 'bob', 'carol', 'dave', 'erin', 'frank', 'grace', 'heidi', 'ivan', 'judy'].map(
      (name, at) => [name, linked(name, name, 100 * (at + 1))],
    ),
  );

  const { verily } = await groupHarness(records);
  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();

  await client.mountBadges(host, { connectionIds: Object.keys(records) });

  const pill = host.links()[0]!;
  const panel = panelOf(host)!;
  const handlers = pill as unknown as Record<string, (event: object) => void>;
  const fire = (type: string, event: object = {}) => handlers[`on${type}`]!(event);
  const rested = () => new Promise((resolve) => setTimeout(resolve, 200));

  // The pill is the short one, and takes no more room than it did.
  assert.equal(pillText(host), '@alice+9');
  assert.equal(panel.attributes['popover'], 'manual');
  assert.equal(panel.attributes['aria-hidden'], 'true');
  assert.equal(panel.popoverOpen, false);

  // No tooltip of the browser's own, which would sit on top of the panel.
  assert.equal(pill.title, '');

  // Eight named, twice what a stacked pill has room for, the rest counted, and who vouches.
  assert.deepEqual(
    panel
      .all()
      .filter((e) => e.className.split(' ').includes('row'))
      .map((row) => row.textContent),
    ['@alice', '@bob', '@carol', '@dave', '@erin', '@frank', '@grace', '@heidi', '+2 more'],
  );

  assert.match(panel.textContent, /Verified \| via: verifier\.test/);

  // A pointer passing over opens nothing.
  fire('pointerenter', { pointerType: 'mouse' });
  fire('pointerleave');
  await rested();
  assert.equal(panel.popoverOpen, false);

  // Nor does a finger, which has nowhere to rest: touching the pill presses it.
  fire('pointerenter', { pointerType: 'touch' });
  await rested();
  assert.equal(panel.popoverOpen, false);

  // One that rests does, under the pill, and leaving shuts it.
  fire('pointerenter', { pointerType: 'mouse' });
  await rested();
  assert.equal(panel.popoverOpen, true);
  assert.equal(panel.style.top, '126px');
  assert.equal(panel.style.left, '40px');
  fire('pointerleave');
  assert.equal(panel.popoverOpen, false);

  // So does pressing the pill, which opens the details in its place.
  fire('pointerenter', { pointerType: 'mouse' });
  await rested();
  fire('pointerdown');
  assert.equal(panel.popoverOpen, false);

  // The keyboard opens it at once, and Escape or moving on shuts it.
  fire('focus');
  assert.equal(panel.popoverOpen, true);
  fire('keydown', { key: 'Escape' });
  assert.equal(panel.popoverOpen, false);
  fire('focus');
  fire('blur');
  assert.equal(panel.popoverOpen, false);

  // Focus that a click put there opens nothing.
  pill.keyboard = false;
  fire('focus');
  assert.equal(panel.popoverOpen, false);
});

test('a panel the browser shut with its host leaves nothing behind and opens again', async () => {
  const records = {
    first: linked('first', 'alice', 100),
    second: linked('second', 'bob', 200),
  };

  const { verily, defined, heard } = await groupHarness(records);
  const badge = new defined['verily-badge']!() as Element & { disconnectedCallback(): void };

  await verily
    .init({ backendUrl: 'https://verifier.test/api/verily' })
    .mountBadges(badge, { connectionIds: Object.keys(records) });

  const pill = badge.links()[0]!;
  const panel = panelOf(badge)!;
  const handlers = pill as unknown as Record<string, (event: object) => void>;

  const rest = async () => {
    handlers['onpointerenter']!({ pointerType: 'mouse' });
    await new Promise((resolve) => setTimeout(resolve, 200));
  };

  await rest();
  assert.equal(panel.popoverOpen, true);

  assert.deepEqual(
    heard.map(([type]) => type),
    ['scroll'],
  );

  // The page takes the badge out while its panel is open. The browser shuts the popover
  // itself and says nothing, and the badge lets go of the scroll it was waiting for.
  panel.popoverOpen = false;
  badge.disconnectedCallback();
  assert.equal(heard.length, 0);

  // Put back unchanged, it opens as it did, and is listening once and not twice.
  await rest();
  assert.equal(panel.popoverOpen, true);
  assert.equal(heard.length, 1);

  // A host that is not the badge element has no such moment to hear of. Its panel still
  // opens again afterwards, because whether it is open is asked of the browser each time.
  panel.popoverOpen = false;
  await rest();
  assert.equal(panel.popoverOpen, true);
  assert.equal(heard.length, 1);

  // And the scroll it was left waiting for ends the wait when it comes.
  (heard[0]![1] as () => void)();
  assert.equal(panel.popoverOpen, false);
  assert.equal(heard.length, 0);
});

test('a panel taller than the window drops its last accounts into the count until it fits', async () => {
  const records = Object.fromEntries(
    ['alice', 'bob', 'carol', 'dave', 'erin', 'frank'].map((name, at) => [
      name,
      linked(name, name, 100 * (at + 1)),
    ]),
  );

  const { verily, resize } = await groupHarness(records);
  const host = new Element();

  await verily
    .init({ backendUrl: 'https://verifier.test/api/verily' })
    .mountBadges(host, { connectionIds: Object.keys(records) });

  const pill = host.links()[0]!;
  const panel = panelOf(host)!;
  const handlers = pill as unknown as Record<string, (event: object) => void>;

  const rows = () =>
    panel.all().filter((e) => e.className.split(' ').includes('row')) as (Element & {
      hidden?: boolean;
    })[];

  const seen = () =>
    rows()
      .filter((row) => !row.hidden)
      .map((row) => row.textContent);

  // Thirty pixels a row that is showing, and twenty-four for the line beneath them: as
  // tall as that, or as its own height limit lets it be, which is what a browser measures.
  const natural = () => 24 + 30 * rows().filter((row) => !row.hidden).length;

  panel.getBoundingClientRect = () => ({
    top: 0,
    bottom: 0,
    left: 0,
    right: 0,
    width: 180,
    height: Math.min(natural(), parseFloat(panel.style.maxHeight ?? '') || Infinity),
  });

  const open = (pillAt: { top: number; bottom: number }) => {
    pill.getBoundingClientRect = () => ({
      ...pillAt,
      left: 40,
      right: 140,
      width: 100,
      height: 20,
    });

    handlers['onpointerleave']!({});
    handlers['onfocus']!({});
  };

  // In an 800 pixel window there is room for all six beneath the pill, and no count.
  open({ top: 100, bottom: 120 });
  assert.deepEqual(seen(), ['@alice', '@bob', '@carol', '@dave', '@erin', '@frank']);
  assert.equal(panel.style.top, '126px');

  // Near the bottom there is more room above, enough for all of it, so it goes there.
  open({ top: 700, bottom: 720 });
  assert.equal(seen().length, 6);
  assert.equal(panel.style.top, `${700 - 6 - (24 + 30 * 6)}px`);

  // With the pill in the middle of a window 240 pixels high, neither side takes six rows.
  // The larger is the 106 beneath it, which takes two: one account and the count.
  resize(240);
  open({ top: 100, bottom: 120 });
  assert.deepEqual(seen(), ['@alice', '+5 more']);
  assert.equal(panel.style.top, '126px');
  assert.equal(panel.style.maxHeight, '106px');
  assert.ok(natural() <= 106);

  // Opened again in the same window, it is measured afresh and says the same. The limit
  // left from the last opening must not make every row look as if it fits.
  open({ top: 100, bottom: 120 });
  assert.deepEqual(seen(), ['@alice', '+5 more']);
  assert.ok(natural() <= 106);

  // A little more room, and it takes a second account while still counting the rest.
  resize(270);
  open({ top: 100, bottom: 120 });
  assert.deepEqual(seen(), ['@alice', '@bob', '+4 more']);
  assert.ok(natural() <= 136);

  // Given the room back, every account returns and the count goes.
  resize(800);
  open({ top: 100, bottom: 120 });
  assert.deepEqual(seen(), ['@alice', '@bob', '@carol', '@dave', '@erin', '@frank']);
});

test('a pill opens no panel where the page said not to, where it is stacked, or for one account', async () => {
  const records = {
    first: linked('first', 'alice', 100),
    second: linked('second', 'bob', 200),
  };

  const { verily } = await groupHarness(records);
  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();
  const connectionIds = Object.keys(records);

  await client.mountBadges(host, { connectionIds, peek: false });
  assert.equal(panelOf(host), undefined);
  assert.equal(pillText(host), '@alice+1');
  assert.match(host.links()[0]!.title, /Verified \| via: verifier\.test/);
  assert.equal((host.links()[0] as unknown as { onpointerenter: unknown }).onpointerenter, null);

  await client.mountBadges(host, { connectionIds, stacked: true });
  assert.equal(panelOf(host), undefined);

  // Drawn again as the short pill, it has its panel, and only the one.
  await client.mountBadges(host, { connectionIds });
  assert.equal(host.all().filter((e) => e.className === 'peek').length, 1);

  await client.mountBadges(host, { connectionIds: ['first'] });
  assert.equal(panelOf(host), undefined);
  assert.equal(host.textContent, '@alice');
});

test('a stacked pill of one account is the ordinary pill', async () => {
  const { verily } = await groupHarness({
    first: linked('first', 'alice', 100),
    second: linked('second', 'bob', 200, { status: 'expired', expiresAt: 1 }),
  });

  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();

  await client.mountBadges(host, { connectionIds: ['first', 'second'], stacked: true });

  assert.equal(host.textContent, '@alice');
  assert.ok(!host.links()[0]!.className.includes('stacked'));
});

test('a lapsed account never leads the pill or counts, but keeps its place in the dialog', async () => {
  const { verily, cards } = await groupHarness({
    first: linked('first', 'alice', 100, { status: 'expired', expiresAt: 1 }),
    second: linked('second', 'bob', 200),
    third: linked('third', 'carol', 300, { status: 'revoked', revokedAt: 5 }),
    fourth: linked('fourth', 'dave', 400),
  });

  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();

  await client.mountBadges(host, { connectionIds: ['first', 'second', 'third', 'fourth'] });

  // Two are verified now: the earlier of them leads, and the other is the one more.
  assert.equal(pillText(host), '@bob+1');

  const opened = await cards(host);

  assert.deepEqual(
    opened.cards.slice(1).map((card) => card.textContent.match(/@(alice|bob|carol|dave)/)![1]),
    ['alice', 'bob', 'carol', 'dave'],
  );

  assert.match(opened.cards[1]!.textContent, /Expired/);
  assert.match(opened.cards[3]!.textContent, /Revoked/);

  // With none verified, the first connected is shown as what it is, with no count.
  const lapsed = await groupHarness({
    first: linked('first', 'alice', 100, { status: 'expired', expiresAt: 1 }),
    second: linked('second', 'bob', 200, { status: 'revoked', revokedAt: 5 }),
  });

  const none = new Element();

  await lapsed.verily
    .init({ backendUrl: 'https://verifier.test/api/verily' })
    .mountBadges(none, { connectionIds: ['second', 'first'] });

  assert.match(none.textContent, /^@aliceExpired$/);
});

test('accounts of different subjects, or none readable, are not presented as one', async () => {
  const { verily } = await groupHarness({
    mine: linked('mine', 'alice', 100),
    theirs: linked('theirs', 'mallory', 200, {
      local: { label: 'Mallory', reference: 'member-2' },
    }),
    elsewhere: linked('elsewhere', 'eve', 300, { siteName: 'other.test' }),
    hidden: linked('hidden', 'bob', 400, { visibility: 'unlisted' }),
  });

  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });

  for (const ids of [
    ['mine', 'theirs'],
    ['mine', 'elsewhere'],
    ['nothing', 'nowhere'],
  ]) {
    const host = new Element();

    await client.mountBadges(host, { connectionIds: ids });
    assert.match(host.textContent, /Unavailable/, ids.join(' '));
    assert.equal(host.links().length, 0);
  }

  // A record the public may not read is never drawn from a fetch, even beside one it may.
  const host = new Element();

  await client.mountBadges(host, { connectionIds: ['mine', 'hidden'] });
  assert.equal(host.textContent, '@alice');
});

test('a signed record says so on its card, and says how checking it went', async () => {
  const mine = await signer(await generateSigningKey('verifier.test'));
  const other = await signer(await generateSigningKey('verifier.test'));
  const at = (name: string) => `https://verifier.test/api/verily/connections/${name}`;

  const signedBy = (record: ReturnType<typeof linked>, by = mine) => {
    const { status: _status, ...rest } = record;

    return by.sign({ type: 'verily-evidence', version: 1, issuedAt: 1, ...rest } as never);
  };

  const good = linked('good', 'alice', 100, { signedUrl: `${at('good')}?format=signed` });
  const swapped = linked('swapped', 'bob', 200, { signedUrl: `${at('swapped')}?format=signed` });
  const forged = linked('forged', 'carol', 300, { signedUrl: `${at('forged')}?format=signed` });
  const unread = linked('unread', 'dave', 400, { signedUrl: `${at('unread')}?format=signed` });
  const plain = linked('plain', 'erin', 500);

  const { verily, cards } = await groupHarness({
    keys: { keys: [mine.key] },
    good: await signedBy(good),
    // A true signature, over another record.
    swapped: await signedBy(good),
    // This record, signed by a key the verifier does not list.
    forged: await signedBy(forged, other),
  });

  const host = new Element();

  verily.presentConnections(host, [good, swapped, forged, unread, plain]);

  const opened = await cards(host);

  /** The cards as they stand: a failed check draws them again. */
  const shown = () => opened.dialog.all().filter((found) => found.className.includes('account'));

  /** What a card says beside its verifier, and the link it has there. */
  const said = (handle: string) => {
    const card = shown().find((found) => found.textContent.includes(`@${handle}`))!;

    return {
      text: beside(card),
      link: card.links().find((link) => link.textContent.startsWith('sign')),
      alert: card.all().find((found) => found.attributes['role'] === 'alert'),
      caution: card.all().find((found) => found.className === 'caution'),
    };
  };

  // A record from a verifier that signs nothing says nothing.
  assert.equal(said('erin').text, '');

  const settled = () =>
    said('alice').text === 'signed' &&
    said('dave').text === 'signed ⚠' &&
    ['bob', 'carol'].every((handle) => said(handle).alert);

  for (let i = 0; i < 100 && !settled(); i++)
    await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(said('alice').text, 'signed');
  assert.match(said('alice').link!.title, new RegExp(`key ${mine.key.id}`));

  // A signed record that fails is a warning, and links nowhere.
  for (const handle of ['bob', 'carol']) {
    assert.equal(said(handle).alert!.textContent, 'bad signature');
    assert.equal(said(handle).text, 'bad signature');

    // What that means is in its tooltip, for a reader who has never met a signature.
    assert.match(
      said(handle).alert!.title,
      /does not match the signature verifier\.test put on it, so it may have been altered/,
    );

    assert.equal(said(handle).link, undefined);
  }

  // A signed record that could not be read is no verdict either way: the card says it is
  // signed, with a warning sign in its pill that says on hover why it was not checked.
  assert.equal(said('dave').text, 'signed ⚠');
  assert.equal(said('dave').link!.href, `${unread.evidenceUrl}#signed`);
  assert.equal(said('dave').caution!.title, 'The signature could not be read, retrying.');
  assert.equal(said('alice').caution, undefined);

  // A record whose signature failed is not called verified, on its card or in the pill.
  const state = (handle: string) =>
    shown()
      .find((found) => found.textContent.includes(`@${handle}`))!
      .all()
      .find((found) => found.className === 'state')!.textContent;

  assert.deepEqual(['alice', 'bob', 'carol', 'dave', 'erin'].map(state), [
    'Verified',
    'Unconfirmed',
    'Unconfirmed',
    'Verified',
    'Verified',
  ]);

  // Five accounts were verified and two failed, so the pill counts the three that stand.
  assert.equal(pillText(host), '@alice+2');

  const alone = new Element();

  verily.presentConnections(alone, [swapped]);
  assert.equal(alone.textContent, '@bobUnconfirmed');

  // A record whose signed record is at no address a page may follow is not drawn at all.
  const refused = new Element();

  verily.presentConnections(refused, [
    linked('first', 'alice', 100, { signedUrl: 'javascript:alert(1)' }),
  ]);

  assert.equal(refused.textContent, 'Unavailable');

  // Nor is one whose signed record is anywhere but beside the record it was made from: the
  // keys are read from where the record lives, and one from elsewhere has no claim on them.
  for (const signedUrl of [
    'https://elsewhere.test/api/verily/connections/first?format=signed',
    'https://verifier.test/api/verily/connections/second?format=signed',
    'https://verifier.test/api/verily/connections/first',
  ]) {
    const elsewhere = new Element();

    verily.presentConnections(elsewhere, [linked('first', 'alice', 100, { signedUrl })]);
    assert.equal(elsewhere.textContent, 'Unavailable');
  }
});

test('a card says it is checking a signature until the check comes back', async () => {
  const mine = await signer(await generateSigningKey('verifier.test'));

  const good = linked('good', 'alice', 100, {
    signedUrl: 'https://verifier.test/api/verily/connections/good?format=signed',
  });

  const {
    status: _status,
    signedUrl: _signedUrl,
    ...rest
  } = good as typeof good & {
    signedUrl: string;
  };

  let release = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const { verily, cards } = await groupHarness(
    {
      keys: { keys: [mine.key] },
      good: await mine.sign({ type: 'verily-evidence', version: 1, issuedAt: 1, ...rest } as never),
    },
    () => held,
  );

  const host = new Element();

  verily.presentConnections(host, [good]);

  const opened = await cards(host);

  const card = () => opened.dialog.all().filter((found) => found.className.includes('account'))[1]!;

  const waiting = () =>
    card()
      .all()
      .filter((found) => found.attributes['role'] === 'status');

  const said = () => beside(card());

  const reachable = () =>
    card().children.filter((part) => !(part as unknown as { inert?: boolean }).inert);

  // Nothing has answered yet. The whole card is veiled and out of reach, under a word
  // saying its signature is being checked: nothing on it is read before it is borne out.
  assert.equal(card().className, 'account veiled');

  assert.deepEqual(
    reachable().map((part) => part.textContent),
    ['Checking signature…'],
  );

  assert.equal(waiting().length, 1);
  assert.equal(said(), '');

  release();

  for (let i = 0; i < 100 && said() !== 'signed'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(said(), 'signed');
  assert.equal(card().className, 'account');
  assert.equal(reachable().length, card().children.length);
  assert.equal(waiting().length, 0);
});

test('a signature check that never answers gives the card back, says why, and tries again', async () => {
  const mine = await signer(await generateSigningKey('verifier.test'));

  const good = linked('good', 'alice', 100, {
    signedUrl: 'https://verifier.test/api/verily/connections/good?format=signed',
  });

  const {
    status: _status,
    signedUrl: _signedUrl,
    ...rest
  } = good as typeof good & {
    signedUrl: string;
  };

  const waits: number[] = [];
  let answering = false;

  // The verifier does not answer at first. The five-second limit is run in a moment, and
  // no other timer is changed.
  const { verily, cards, polls } = await groupHarness(
    {
      keys: { keys: [mine.key] },
      good: await mine.sign({ type: 'verily-evidence', version: 1, issuedAt: 1, ...rest } as never),
    },
    () => (answering ? Promise.resolve() : new Promise(() => {})),
    ((handler: () => void, ms = 0) => {
      waits.push(ms);

      return setTimeout(handler, ms === 5000 ? 30 : ms);
    }) as typeof setTimeout,
  );

  const host = new Element();

  verily.presentConnections(host, [good]);

  const opened = await cards(host);
  const card = () => opened.dialog.all().filter((found) => found.className.includes('account'))[1]!;
  const said = () => beside(card());

  const caution = () =>
    card()
      .all()
      .find((found) => found.className === 'caution');

  assert.equal(card().className, 'account veiled');

  for (let i = 0; i < 100 && card().className !== 'account'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));

  // No verdict: the card is in reach again, as the record was read. It is signed, and a
  // warning sign in its pill says on hover that the check ran out of time.
  assert.ok(waits.includes(5000));
  assert.equal(card().className, 'account');
  assert.ok(card().children.every((part) => !(part as unknown as { inert?: boolean }).inert));
  assert.equal(said(), 'signed ⚠');
  assert.equal(caution()!.title, 'Signature check timed out, retrying.');
  assert.match(card().textContent, /Verified/);

  // The verifier comes back, and the dialog's next read checks again without being reopened.
  answering = true;

  for (const poll of polls) poll();

  for (let i = 0; i < 100 && said() !== 'signed'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(said(), 'signed');
  assert.equal(caution(), undefined);
  // The card was never veiled again to do it.
  assert.equal(card().className, 'account');
});

test('a retired record whose signature fails opens its group, on a later check as on the first', async () => {
  const mine = await signer(await generateSigningKey('verifier.test'));
  const other = await signer(await generateSigningKey('verifier.test'));
  const at = (name: string) => `https://verifier.test/api/verily/connections/${name}`;

  const old = linked('old', 'erin', 50, {
    signedUrl: `${at('old')}?format=signed`,
    status: 'retired',
    retiredAt: 700,
    expiresAt: 1,
  });

  const { signedUrl: _signedUrl, ...rest } = old as typeof old & { signedUrl: string };

  // This record, signed by a key the verifier does not list.
  const forged = await other.sign({
    type: 'verily-evidence',
    version: 2,
    issuedAt: 1,
    ...rest,
  } as never);

  // Its signed record cannot be read at first, so nothing is known of it.
  const served: Record<string, unknown> = { keys: { keys: [mine.key] } };
  const { verily, cards, polls } = await groupHarness(served);
  const host = new Element();

  verily.presentConnections(host, [linked('a', 'alice', 100), old]);

  const { dialog } = await cards(host);
  const history = () => dialog.find('details')[0]!;

  const alert = () =>
    history()
      .all()
      .find((found) => found.attributes['role'] === 'alert');

  const until = async (met: () => unknown) => {
    for (let i = 0; i < 100 && !met(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };

  await until(() =>
    history()
      .all()
      .some((found) => found.className === 'caution'),
  );

  assert.equal(history().open, false);
  assert.equal(alert(), undefined);

  // The next read finds it forged. Its status does not change, so no card is drawn again,
  // and the group opens all the same.
  served['old'] = forged;

  for (const poll of polls) poll();

  await until(alert);
  assert.equal(alert()!.textContent, 'bad signature');
  assert.equal(history().open, true);
  dialog.close();

  // Known forged from the start, the group is open as soon as the check comes back.
  const again = new Element();

  verily.presentConnections(again, [linked('a', 'alice', 100), old]);

  const reopened = (await cards(again)).dialog.find('details')[0]!;

  await until(() => reopened.open);
  assert.equal(reopened.open, true);
});

test('a signature mark stands only beside what the signed record says', async () => {
  const mine = await signer(await generateSigningKey('verifier.test'));
  const next = await signer(await generateSigningKey('verifier.test'));
  const at = (name: string) => `https://verifier.test/api/verily/connections/${name}`;

  const signedBy = (record: ReturnType<typeof linked>, by = mine) => {
    const {
      status: _status,
      signedUrl: _signedUrl,
      ...rest
    } = record as ReturnType<typeof linked> & { signedUrl?: string };

    return by.sign({ type: 'verily-evidence', version: 1, issuedAt: 1, ...rest } as never);
  };

  const good = linked('good', 'alice', 100, { signedUrl: `${at('good')}?format=signed` });

  const served: Record<string, unknown> = {
    keys: { keys: [mine.key] },
    good: await signedBy(good),
  };

  const { verily, cards, body, asked } = await groupHarness(served);

  /**
   * Draws records, opens their dialog and, once settled, says for each account its state,
   * what stands beside the verifier, and everything its card and the pill say.
   */
  const marks = async (records: unknown[]) => {
    for (const open of body.all().filter((found) => found.tagName === 'dialog')) open.remove();

    const host = new Element();

    verily.presentConnections(host, records);

    const opened = await cards(host);

    await new Promise((resolve) => setTimeout(resolve, 80));

    const [subject, ...accounts] = opened.dialog
      .all()
      .filter((found) => found.className.includes('account'));

    return {
      pill: pillText(host),
      subject: subject!.textContent,
      accounts: accounts.map((card) => [
        card.all().find((found) => found.className === 'state')!.textContent,
        beside(card),
      ]),
      text: accounts.map((card) => card.textContent).join(' '),
    };
  };

  const plain = await marks([good]);

  assert.deepEqual(plain.accounts, [['Verified', 'signed']]);
  assert.equal(plain.pill, '@alice');

  // A record that says something its signed record does not is drawn as that has it: the
  // mark stands beside the verifier's own words, and what was altered is not shown at all.
  const renamed = await marks([{ ...good, external: { ...good.external, handle: 'mallory' } }]);

  assert.deepEqual(renamed.accounts, [['Verified', 'signed']]);
  assert.match(renamed.text, /@alice/);
  assert.doesNotMatch(renamed.text, /mallory/);
  assert.equal(renamed.pill, '@alice');

  const relabelled = await marks([{ ...good, local: { ...good.local, label: 'Mallory' } }]);

  assert.deepEqual(relabelled.accounts, [['Verified', 'signed']]);
  assert.match(relabelled.subject, /Alice/);
  assert.doesNotMatch(relabelled.subject, /Mallory/);

  const reproved = await marks([
    {
      ...good,
      attestations: {
        ...good.attestations,
        external: [
          {
            by: 'provider',
            method: 'gist',
            confirmedAt: 1,
            artifactUrl: 'https://gist.github.com/mallory/1',
          },
        ],
      },
    },
  ]);

  assert.deepEqual(reproved.accounts, [['Verified', 'signed']]);
  assert.equal(reproved.text, plain.text);

  // What stands now is no part of a signed record, so that is kept as the record was read.
  const lapsed = await marks([{ ...good, status: 'expired', expiresAt: good.expiresAt }]);

  assert.equal(lapsed.accounts[0]![0], 'Expired');

  // One naming another record under the same address is shown what its own check finds,
  // not the first's.
  assert.deepEqual((await marks([{ ...good, id: 'other' }])).accounts, [
    ['Unconfirmed', 'bad signature'],
  ]);

  // And the record that was signed is still vouched for after all of those.
  assert.deepEqual((await marks([good])).accounts, [['Verified', 'signed']]);

  // A signed record holding an address no page may follow is not drawn from: the record is
  // shown as it was read, its signature unchecked.
  const unsafe = linked('unsafe', 'dave', 150, { signedUrl: `${at('unsafe')}?format=signed` });

  served['unsafe'] = await signedBy({
    ...unsafe,
    external: { ...unsafe.external, profileUrl: 'javascript:alert(1)' },
  });

  const refused = await marks([unsafe]);

  assert.deepEqual(refused.accounts, [['Verified', 'signed ⚠']]);
  assert.ok(refused.accounts.length === 1 && !JSON.stringify(refused).includes('javascript'));

  // The verifier changes keys while the page is open: a record signed by the new one is
  // looked up in the list as it is now before it is called unsigned.
  const later = linked('later', 'bob', 200, { signedUrl: `${at('later')}?format=signed` });

  served['later'] = await signedBy(later, next);
  served.keys = { keys: [next.key, mine.key] };

  const before = asked.filter((id) => id === 'keys').length;

  assert.deepEqual((await marks([later])).accounts, [['Verified', 'signed']]);
  assert.equal(asked.filter((id) => id === 'keys').length, before + 1);

  // A key no list has is asked after once more, and then the signed record fails.
  const forged = linked('forged', 'carol', 300, { signedUrl: `${at('forged')}?format=signed` });

  served['forged'] = await signedBy(
    forged,
    await signer(await generateSigningKey('verifier.test')),
  );

  assert.deepEqual((await marks([forged])).accounts, [['Unconfirmed', 'bad signature']]);
});

test('records the page hands over are drawn without a fetch, unlisted ones with no link', async () => {
  const { verily, asked, cards } = await groupHarness({});

  const records = [
    linked('second', 'bob', 200, { visibility: 'unlisted' }),
    linked('first', 'alice', 100, { visibility: 'unlisted' }),
  ];

  const host = new Element();

  verily.presentConnections(host, records);
  assert.equal(pillText(host), '@alice+1');

  // Nobody can open an unlisted record's page, so the pill is a button and links nowhere.
  assert.equal(host.links().length, 0);
  assert.equal(host.find('button').length, 1);

  const opened = await cards(host);

  assert.deepEqual(
    opened.cards.slice(1).map((card) => card.textContent.match(/@(alice|bob|carol|dave)/)![1]),
    ['alice', 'bob'],
  );

  // The verifier is named on each card and linked from none of them.
  assert.equal(opened.dialog.textContent.match(/via: verifier\.test/g)!.length, 2);
  assert.ok(opened.dialog.links().every((link) => !link.href.includes('verifier.test')));
  assert.deepEqual(asked, []);

  // A public record handed over keeps its link, and one alone is the pill it always was.
  const shown = new Element();

  verily.presentConnections(shown, [linked('only', 'alice', 100)]);
  assert.equal(shown.textContent, '@alice');
  assert.equal(shown.links()[0]!.href, 'https://verifier.test/api/verily/connections/only');

  for (const bad of [
    undefined,
    [],
    'records',
    [{ id: 'x' }],
    [records[0], linked('z', 'eve', 1, { local: { label: 'Eve', reference: 'member-9' } })],
    [
      linked('y', 'eve', 1, {
        external: { id: 'e', handle: 'eve', profileUrl: 'javascript:alert(1)' },
      }),
    ],
  ]) {
    const refused = new Element();

    verily.presentConnections(refused, bad);
    assert.match(refused.textContent, /Unavailable/);
  }

  assert.deepEqual(asked, []);
});

test('one account on several records is one card, and counts once', async () => {
  const { verily, cards } = await groupHarness({});

  const gist = {
    by: 'provider',
    method: 'gist',
    artifactUrl: 'https://gist.github.com/a/1',
    confirmedAt: Date.now(),
  };

  const same = {
    external: { id: 'gh-1', handle: 'alice', profileUrl: 'https://github.com/alice' },
  };

  const host = new Element();

  verily.presentConnections(host, [
    // The same GitHub account three times over: revoked once, connected again by signing
    // in, and since shown a second way on a record of its own.
    linked('old', 'alice', 100, { ...same, status: 'revoked', revokedAt: 150 }),
    linked('again', 'alice', 200, same),
    linked('proof', 'alice', 300, {
      ...same,
      attestations: {
        local: { by: 'backend', method: 'declared', confirmedAt: 1 },
        external: [gist],
      },
    }),
    linked('other', 'bob', 250),
  ]);

  // Two accounts, not four records: the first connected leads, and there is one more.
  assert.equal(pillText(host), '@alice+1');

  const opened = await cards(host);

  assert.deepEqual(
    opened.cards.slice(1).map((card) => card.textContent.match(/@(alice|bob|carol|dave)/)![1]),
    ['alice', 'bob'],
  );

  // The account's card reads as verified, with both ways it is shown, and nothing of the
  // record it replaced.
  const card = opened.cards[1]!.textContent;

  assert.match(card, /Verified/);
  assert.match(card, /Signed in with GitHub/);
  assert.match(card, /\+ Published a proof on GitHub/);
  assert.ok(!card.includes('Revoked'));

  // An account with nothing verified is one card too, saying what last became of it.
  const lapsed = await groupHarness({});
  const none = new Element();

  lapsed.verily.presentConnections(none, [
    linked('first', 'alice', 100, { ...same, status: 'expired', expiresAt: 1, approvedAt: 100 }),
    linked('second', 'alice', 200, { ...same, status: 'revoked', revokedAt: 250, approvedAt: 200 }),
  ]);

  assert.match(none.textContent, /^@aliceRevoked$/);
  assert.equal((await lapsed.cards(none)).cards.length, 2);

  // Two different accounts with one provider stay two cards.
  const two = await groupHarness({});
  const pair = new Element();

  two.verily.presentConnections(pair, [linked('a', 'alice', 100), linked('b', 'bob', 200)]);
  assert.equal(pillText(pair), '@alice+1');
  assert.equal((await two.cards(pair)).cards.length, 3);
});

test('a max age reads accounts proved before it as unconfirmed', async () => {
  const { verily, cards } = await groupHarness({});
  const host = new Element();
  const day = 86400000;

  verily.presentConnections(
    host,
    [
      linked('a', 'alice', 100, { authenticatedAt: Date.now() - 40 * day }),
      linked('b', 'bob', 200, { authenticatedAt: Date.now() - day }),
    ],
    { maxAgeMs: 30 * day },
  );

  // alice signed in too long ago, so bob leads and nothing else is counted
  assert.equal(pillText(host), '@bob');

  const opened = await cards(host);
  const alice = opened.cards.find((card) => card.textContent.includes('@alice'))!;

  assert.match(alice.textContent, /Unconfirmed/);

  // without a max age both count
  const plain = new Element();

  verily.presentConnections(plain, [
    linked('a', 'alice', 100, { authenticatedAt: Date.now() - 40 * day }),
    linked('b', 'bob', 200, { authenticatedAt: Date.now() - day }),
  ]);

  assert.equal(pillText(plain), '@alice+1');
});

test('a max age is judged on the proof dates of a signed record, not the ones supplied', async () => {
  const key = await signer(await generateSigningKey('verifier.test'));
  const at = (name: string) => `https://verifier.test/api/verily/connections/${name}`;
  const day = 86400000;
  const recent = Date.now() - day;
  const old = Date.now() - 40 * day;

  const signedBy = (record: ReturnType<typeof linked>) => {
    const { status: _status, ...rest } = record;

    return key.sign({ type: 'verily-evidence', version: 1, issuedAt: 1, ...rest } as never);
  };

  const record = (id: string, handle: string, authenticatedAt: number) =>
    linked(id, handle, 100, { authenticatedAt, signedUrl: `${at(id)}?format=signed` });

  const { verily, cards } = await groupHarness({
    keys: { keys: [key.key] },
    // supplied as recent, signed as old
    aged: await signedBy(record('aged', 'alice', old)),
    // supplied as old, signed as recent
    young: await signedBy(record('young', 'bob', recent)),
  });

  const host = new Element();

  verily.presentConnections(host, [record('aged', 'alice', recent), record('young', 'bob', old)], {
    maxAgeMs: 30 * day,
  });

  // before the checks come back, the supplied dates decide
  assert.equal(pillText(host), '@alice');

  for (let i = 0; i < 100 && pillText(host) !== '@bob'; i++)
    await new Promise((resolve) => setTimeout(resolve, 10));

  // once signed, alice's old proof is too old and bob's recent one counts
  assert.equal(pillText(host), '@bob');

  const opened = await cards(host);

  const state = (handle: string) =>
    opened.dialog
      .all()
      .filter((found) => found.className.includes('account'))
      .find((found) => found.textContent.includes(`@${handle}`))!
      .all()
      .find((found) => found.className === 'state')!.textContent;

  assert.equal(state('alice'), 'Unconfirmed');
  assert.equal(state('bob'), 'Verified');
});

test('new records that leave the pill unchanged still open in the dialog', async () => {
  const { verily, cards } = await groupHarness({});
  const host = new Element();

  verily.presentConnections(host, [linked('a', 'alice', 100), linked('b', 'bob', 200)]);
  assert.equal(pillText(host), '@alice+1');

  // Bob is gone and Carol is there in his place: the same account leads, with one more.
  verily.presentConnections(host, [linked('a', 'alice', 100), linked('c', 'carol', 300)]);
  assert.equal(pillText(host), '@alice+1');

  // The dialog opens on the new records and is still on them after its first check.
  const opened = await cards(host);

  assert.deepEqual(
    opened.cards.slice(1).map((card) => card.textContent.match(/@(alice|bob|carol|dave)/)![1]),
    ['alice', 'carol'],
  );
});

test('connections set on a badge before its script has run are still presented', async () => {
  const { defined } = await groupHarness({});

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const badge = new Badge();

  // What a page leaves behind by assigning before the element is upgraded: a property of
  // the element itself, in front of the class's own.
  Object.defineProperty(badge, 'connections', {
    value: [linked('a', 'alice', 100, { visibility: 'unlisted' })],
    writable: true,
    enumerable: true,
    configurable: true,
  });

  badge.connectedCallback();
  await settle();
  assert.equal(badge.textContent, '@alice');

  // And a later assignment reaches the badge, which it could not while the first hid it.
  badge.connections = [
    linked('a', 'alice', 100, { visibility: 'unlisted' }),
    linked('b', 'bob', 200, { visibility: 'unlisted' }),
  ];

  await settle();
  assert.equal(pillText(badge), '@alice+1');
});

test('evidence set on a badge before its script has run seeds its first paint', async () => {
  // The fetch never answers, so only the evidence handed over can have drawn the pill.
  const { upgrade } = await groupHarness({}, () => new Promise(() => {}));

  const badge = upgrade('verily-badge', { evidence: linked('a', 'alice', 100) }) as Element & {
    connectedCallback(): void;
  };

  badge.attributes['backend-url'] = 'https://verily.test';
  badge.attributes['connection-id'] = 'a';
  badge.connectedCallback();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(badge.textContent, '@alice');
});

test('a badge that goes from one record to several opens its dialog on all of them', async () => {
  const gist = {
    by: 'provider',
    method: 'gist',
    artifactUrl: 'https://gist.github.com/a/1',
    confirmedAt: Date.now(),
  };

  const { verily, cards } = await groupHarness({
    a: linked('a', 'alice', 100),
    lapsed: linked('lapsed', 'bob', 200, { status: 'expired', expiresAt: 1 }),
    again: linked('again', 'alice', 300, {
      external: { id: 'ext-a', handle: 'alice', profileUrl: 'https://github.com/alice' },
      attestations: {
        local: { by: 'backend', method: 'declared', confirmedAt: 1 },
        external: [gist],
      },
    }),
  });

  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const host = new Element();

  await client.mountBadges(host, { connectionIds: ['a'] });
  assert.equal(host.textContent, '@alice');

  // A lapsed account and a second record of the first: neither changes the pill.
  await client.mountBadges(host, { connectionIds: ['a', 'lapsed', 'again'] });
  assert.equal(host.textContent, '@alice');

  const opened = await cards(host);

  assert.equal(opened.cards.length, 3);
  assert.match(opened.cards[1]!.textContent, /\+ Published a proof on GitHub/);
  assert.match(opened.cards[2]!.textContent, /@bob.*Expired/s);

  // With more than one account, the header links to all of them on the verifier.
  const all = 'https://verifier.test/api/verily/published?site=site.test&reference=member-1';

  assert.equal(opened.dialog.links()[0]!.href, all);
  assert.match(opened.dialog.links()[0]!.attributes['aria-label']!, /^View all on /);

  // And back to one: the dialog follows that too.
  const back = await groupHarness({
    a: linked('a', 'alice', 100),
    b: linked('b', 'bob', 200, { status: 'expired', expiresAt: 1 }),
  });

  const other = new Element();
  const again = back.verily.init({ backendUrl: 'https://verifier.test/api/verily' });

  await again.mountBadges(other, { connectionIds: ['a', 'b'] });
  await again.mountBadges(other, { connectionIds: ['a'] });
  const one = await back.cards(other);

  assert.equal(one.cards.length, 2);
  // One account has its own page behind "via:", so there is nothing more to view.
  assert.ok(one.dialog.links().every((link) => !link.href.includes('/published')));
});

test('records taken away while the dialog is open stop being shown in it', async () => {
  const { verily, cards, polls } = await groupHarness({});
  const host = new Element();

  verily.presentConnections(host, [linked('a', 'alice', 100), linked('b', 'bob', 200)]);

  const opened = await cards(host);

  assert.equal(opened.cards.length, 3);

  // The page clears them. The pill says so at once, and the dialog on its next check.
  verily.presentConnections(host, []);
  assert.match(host.textContent, /Unavailable/);

  for (const poll of polls) poll();

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.match(opened.dialog.textContent, /Verification unavailable/);
  assert.ok(!opened.dialog.textContent.includes('@alice'));
});

test('each account in an open dialog lapses at its own deadline', async () => {
  const { verily, cards } = await groupHarness({});
  const host = new Element();
  const soon = Date.now();

  verily.presentConnections(host, [
    // Deadlines far enough apart that a loaded machine still checks between them.
    linked('a', 'alice', 100, { expiresAt: soon + 400 }),
    linked('b', 'bob', 200, { expiresAt: soon + 1000 }),
    linked('c', 'carol', 300),
  ]);

  const opened = await cards(host);

  const states = () =>
    opened.dialog
      .all()
      .filter((e) => e.className === 'state')
      .map((e) => e.textContent);

  assert.deepEqual(states(), ['Verified', 'Verified', 'Verified']);
  await new Promise((resolve) => setTimeout(resolve, 700 - (Date.now() - soon)));
  assert.deepEqual(states(), ['Expired', 'Verified', 'Verified']);

  // The second deadline is watched too, without waiting for the next check.
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual(states(), ['Expired', 'Expired', 'Verified']);
});

test('an account whose leading record runs out is taken up by another of its records', async () => {
  const { verily, cards } = await groupHarness({});
  const host = new Element();

  const same = {
    external: { id: 'gh-1', handle: 'alice', profileUrl: 'https://github.com/alice' },
  };

  const gist = {
    by: 'provider',
    method: 'gist',
    artifactUrl: 'https://gist.github.com/a/1',
    confirmedAt: Date.now(),
  };

  verily.presentConnections(host, [
    // One account on two records. The earlier one speaks for it, and runs out first.
    linked('early', 'alice', 100, { ...same, expiresAt: Date.now() + 60 }),
    linked('later', 'alice', 200, {
      ...same,
      attestations: {
        local: { by: 'backend', method: 'declared', confirmedAt: 1 },
        external: [gist],
      },
    }),
  ]);

  const opened = await cards(host);

  const card = () =>
    opened.dialog.all().filter((found) => found.className.includes('account'))[1]!.textContent;

  assert.equal(opened.cards.length, 2);
  assert.match(card(), /Verified/);
  assert.match(card(), /Signed in with GitHub/);

  // Past the first record's deadline, with no check in between: still one card, still
  // verified, now on the record that is.
  await new Promise((resolve) => setTimeout(resolve, 110));

  assert.equal(
    opened.dialog.all().filter((found) => found.className.includes('account')).length,
    2,
  );

  assert.match(card(), /Verified/);
  assert.ok(!card().includes('Expired'));
  assert.match(card(), /Published a proof on GitHub/);
  assert.ok(!card().includes('Signed in with GitHub'));
});

test('a badge whose connection ids are cleared stops its open dialog showing them', async () => {
  const { defined, cards, polls } = await groupHarness({
    a: linked('a', 'alice', 100),
    b: linked('b', 'bob', 200),
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    attributeChangedCallback(): void;
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const badge = new Badge();

  badge.setAttribute('backend-url', 'https://verifier.test/api/verily');
  badge.setAttribute('connection-ids', 'a b');
  badge.connectedCallback();
  await settle();
  assert.equal(pillText(badge), '@alice+1');

  const opened = await cards(badge);

  assert.equal(opened.cards.length, 3);

  // The page names no connections any more.
  badge.removeAttribute('connection-ids');
  badge.attributeChangedCallback();
  await settle();

  for (const poll of polls) poll();

  await settle();
  assert.match(opened.dialog.textContent, /Verification unavailable/);
  assert.ok(!opened.dialog.textContent.includes('@alice'));
});

test('a read that finishes after the host has moved on changes nothing', async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const { verily, cards, defined } = await groupHarness(
    { a: linked('a', 'alice', 100), b: linked('b', 'bob', 200) },
    () => gate,
  );

  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });

  // Records handed over while a fetch for other ones is still out.
  const replaced = new Element();
  const slow = client.mountBadges(replaced, { connectionIds: ['a', 'b'] });

  verily.presentConnections(replaced, [linked('c', 'carol', 300, { visibility: 'unlisted' })]);
  assert.equal(replaced.textContent, '@carol');

  // A fetch that will fail, overtaken the same way: its failure is not this host's either.
  const failing = new Element();
  const doomed = client.mountBadges(failing, { connectionIds: ['missing', 'gone'] });

  verily.presentConnections(failing, [linked('d', 'dave', 400, { visibility: 'unlisted' })]);

  // The ids cleared from a badge while its fetch is out.
  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    attributeChangedCallback(): void;
  };

  const cleared = new Badge();

  cleared.setAttribute('backend-url', 'https://verifier.test/api/verily');
  cleared.setAttribute('connection-ids', 'a b');
  cleared.connectedCallback();
  await settle();
  cleared.removeAttribute('connection-ids');
  cleared.attributeChangedCallback();
  await settle();

  release();
  await Promise.all([slow, doomed]);
  await settle();

  assert.equal(replaced.textContent, '@carol');
  assert.equal(failing.textContent, '@dave');
  assert.ok(!cleared.textContent.includes('@alice'));
  assert.ok(!cleared.textContent.includes('Unavailable'));

  // The dialog is on the newer records as well, and stays on them.
  const opened = await cards(replaced);

  assert.equal(opened.cards.length, 2);
  assert.match(opened.cards[1]!.textContent, /@carol/);
});

test('an open dialog does not show a read the host moved on from while it was out', async () => {
  let gate: Promise<void> | undefined;
  let release!: () => void;
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const { verily, cards, polls } = await groupHarness(
    { a: linked('a', 'alice', 100), b: linked('b', 'bob', 200) },
    () => gate ?? Promise.resolve(),
  );

  const host = new Element();

  await verily
    .init({ backendUrl: 'https://verifier.test/api/verily' })
    .mountBadges(host, { connectionIds: ['a', 'b'] });

  const opened = await cards(host);

  assert.equal(opened.cards.length, 3);

  // The dialog's periodic check goes out, and is still out when the page hands the host
  // different records.
  gate = new Promise<void>((resolve) => (release = resolve));

  for (const poll of polls) poll();

  await settle();
  verily.presentConnections(host, [linked('c', 'carol', 300, { visibility: 'unlisted' })]);
  release();
  gate = undefined;
  await settle();
  await settle();

  const shown = opened.dialog.all().filter((found) => found.className.includes('account'));

  assert.equal(shown.length, 2);
  assert.match(shown[1]!.textContent, /@carol/);
  assert.ok(!opened.dialog.textContent.includes('@bob'));
});

test("a holder's own badge connects, renews and removes from its dialog, and comes back", async () => {
  const { defined, asked, cards, body } = await groupHarness({
    handoff: { token: 'vouched' },
    session: { session: 'opened' },
    disconnect: { ok: true },
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
    dispatched: { type: string; detail: unknown }[];
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const labelled = (within: Element, text: string) =>
    within.find('button').find((b) => b.textContent === text);

  // Anyone else's view of the same accounts: nothing to do but read.
  const shown = new Badge();

  shown.connections = [linked('a', 'alice', 100, { visibility: 'unlisted' })];
  shown.connectedCallback();
  await settle();

  const read = await cards(shown);

  assert.equal(labelled(read.dialog, 'Add account'), undefined);
  assert.equal(labelled(read.dialog, 'Remove'), undefined);
  read.dialog.close();

  // The holder's own, which the page marks by naming where a handoff comes from.
  const badge = new Badge();

  badge.attributes['backend-url'] = 'https://verifier.test/api/verily';
  badge.attributes['handoff-url'] = '/api/verily/handoff';

  badge.connections = [
    linked('a', 'alice', 100, { visibility: 'unlisted' }),
    linked('b', 'bob', 200, { visibility: 'unlisted', status: 'revoked', revokedAt: 300 }),
  ];

  badge.connectedCallback();
  await settle();

  const { dialog, cards: accounts } = await cards(badge);

  // An account still linked can be renewed or removed. One already removed cannot.
  assert.ok(labelled(accounts[1]!, 'Renew'));
  assert.ok(labelled(accounts[1]!, 'Remove'));
  assert.equal(labelled(accounts[2]!, 'Remove'), undefined);

  // Connecting another opens the connect dialog in this one's place, with a way back.
  labelled(dialog, 'Add account')!.listeners['click']![0]!({});
  await settle();

  const open = () => body.all().filter((found) => found.tagName === 'dialog' && found.open);

  assert.equal(dialog.open, false);

  const [connect] = open();

  assert.equal(connect!.find('h2')[0]!.textContent, 'Verify an account');

  const back = connect!.find('button').find((b) => b.attributes['aria-label'] === 'Back')!;

  back.listeners['click']![0]!({});
  await settle();

  const [details] = open();

  assert.equal(details!.find('h2')[0]!.textContent, 'Verification details');

  // Removing asks once more, then removes through the backend and tells the host.
  const row = details!.all().filter((e) => e.className.includes('account'))[1]!;

  labelled(row, 'Remove')!.listeners['click']![0]!({});
  assert.match(row.textContent, /Remove this link\?/);
  assert.equal(asked.includes('disconnect'), false);

  labelled(row, 'Remove')!.listeners['click']![0]!({});
  await settle();
  await settle();

  assert.deepEqual(asked.slice(-3), ['handoff', 'session', 'disconnect']);

  const told = badge.dispatched.at(-1)!;

  assert.equal(told.type, 'verily-result');
  assert.equal(JSON.stringify(told.detail), '{"outcome":"removed","connectionId":"a"}');

  // The dialog shows it removed at once, before the page hands over new records.
  const after = details!.all().filter((e) => e.className.includes('account'))[1]!;

  assert.match(after.textContent, /Revoked/i);
  assert.equal(labelled(after, 'Remove'), undefined);
});

test('removing an account that stands on several records removes every one of them', async () => {
  const { defined, asked, cards } = await groupHarness({
    handoff: { token: 'vouched' },
    session: { session: 'opened' },
    disconnect: { ok: true },
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
    dispatched: { type: string; detail: unknown }[];
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const labelled = (within: Element, text: string) =>
    within.find('button').find((b) => b.textContent === text);

  const badge = new Badge();

  badge.attributes['backend-url'] = 'https://verifier.test/api/verily';
  badge.attributes['handoff-url'] = '/api/verily/handoff';

  // One account shown two ways, signed in and by a published proof, with a third record
  // that could not be confirmed lately and so is not shown. One card.
  const alice = { id: 'ext-alice', handle: 'alice', profileUrl: 'https://github.com/alice' };

  badge.connections = [
    linked('a', 'alice', 100, { external: alice }),
    linked('c', 'alice', 150, {
      external: alice,
      attestations: {
        local: { by: 'backend', method: 'declared', confirmedAt: 1 },
        external: [
          {
            by: 'provider',
            method: 'gist',
            artifactUrl: 'https://gist.github.com/alice/abc',
            expect: 'verily-token',
            confirmedAt: 2,
          },
        ],
      },
    }),
    linked('d', 'alice', 175, { external: alice, status: 'unconfirmed' }),
    linked('e', 'alice', 50, { external: alice, status: 'revoked', revokedAt: 60 }),
  ];

  badge.connectedCallback();
  await settle();

  const { dialog, cards: accounts } = await cards(badge);

  assert.equal(accounts.length, 2);

  labelled(accounts[1]!, 'Remove')!.listeners['click']![0]!({});
  labelled(accounts[1]!, 'Remove')!.listeners['click']![0]!({});

  for (let i = 0; i < 9; i++) await settle();

  // Every record still standing goes, the unconfirmed one too, and the host hears of each.
  // The one already revoked is not asked for again.
  assert.equal(asked.filter((id) => id === 'disconnect').length, 3);

  assert.deepEqual(
    badge.dispatched.slice(-3).map((told) => JSON.stringify(told.detail)),
    [
      '{"outcome":"removed","connectionId":"a"}',
      '{"outcome":"removed","connectionId":"c"}',
      '{"outcome":"removed","connectionId":"d"}',
    ],
  );

  // Nothing is left to take the card up again: the account reads as removed.
  const after = dialog.all().filter((e) => e.className.includes('account'));

  assert.equal(after.length, 2);
  assert.match(after[1]!.textContent, /Revoked/i);
  assert.equal(labelled(after[1]!, 'Remove'), undefined);
});

test('an account shown as removed can still have its older unrevoked records removed', async () => {
  const { defined, asked, cards } = await groupHarness({
    handoff: { token: 'vouched' },
    session: { session: 'opened' },
    disconnect: { ok: true },
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
    dispatched: { type: string; detail: unknown }[];
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  const labelled = (within: Element, text: string) =>
    within.find('button').find((b) => b.textContent === text);

  const badge = new Badge();

  badge.attributes['backend-url'] = 'https://verifier.test/api/verily';
  badge.attributes['handoff-url'] = '/api/verily/handoff';

  // The record approved last was revoked and so speaks for the account, but an earlier
  // one is only unconfirmed and could be confirmed again.
  const alice = { id: 'ext-alice', handle: 'alice', profileUrl: 'https://github.com/alice' };

  badge.connections = [
    linked('a', 'alice', 100, { external: alice, status: 'unconfirmed', approvedAt: 800 }),
    linked('b', 'alice', 200, { external: alice, status: 'revoked', revokedAt: 950 }),
  ];

  badge.connectedCallback();
  await settle();

  const { dialog, cards: accounts } = await cards(badge);

  assert.match(accounts[1]!.textContent, /Revoked/i);

  labelled(accounts[1]!, 'Remove')!.listeners['click']![0]!({});
  labelled(accounts[1]!, 'Remove')!.listeners['click']![0]!({});

  for (let i = 0; i < 6; i++) await settle();

  assert.equal(asked.filter((id) => id === 'disconnect').length, 1);

  assert.equal(
    JSON.stringify(badge.dispatched.at(-1)!.detail),
    '{"outcome":"removed","connectionId":"a"}',
  );

  // With nothing left to remove, the offer goes.
  const [, after] = dialog.all().filter((e) => e.className.includes('account'));

  assert.equal(labelled(after!, 'Remove'), undefined);
});

/** The handles on a dialog's account cards, in the order they are drawn. */
const handles = (drawn: Element[]) =>
  drawn.slice(1).map((card) => card.textContent.match(/@(alice|bob|carol|dave|erin)/)![1]);

test('the preferred account leads, unused ones follow the rest, and retired ones sit at the foot', async () => {
  const records = {
    first: linked('first', 'alice', 100, { mark: 'unused' }),
    second: linked('second', 'bob', 200, { status: 'retired', retiredAt: 700, expiresAt: 1 }),
    third: linked('third', 'carol', 300),
    fourth: linked('fourth', 'dave', 400, { mark: 'preferred' }),
    fifth: linked('fifth', 'erin', 500),
  };

  const { verily, cards } = await groupHarness(records);
  const client = verily.init({ backendUrl: 'https://verifier.test/api/verily' });
  const ids = Object.keys(records);
  const host = new Element();

  await client.mountBadges(host, { connectionIds: ids });

  // Preferring an account is what pins it. The retired one is not counted at all.
  assert.equal(pillText(host), '@dave+3');

  assert.match(
    host.links()[0]!.attributes['aria-label']!,
    /GitHub @dave, GitHub @carol, GitHub @erin, GitHub @alice: Verified/,
  );

  const opened = await cards(host);

  assert.deepEqual(handles(opened.cards), ['dave', 'carol', 'erin', 'alice', 'bob']);

  // Each says what the holder said of it, in their words and once.
  assert.match(opened.cards[1]!.textContent, /Preferred/);
  assert.match(opened.cards[4]!.textContent, /No longer used/);
  assert.doesNotMatch(opened.cards[2]!.textContent, /Preferred|No longer used/);

  // The retired account is in a group of its own, under what says so and after the rest.
  const drawn = opened.dialog.all();
  const group = drawn.find((found) => found.className === 'group')!;

  assert.equal(group.textContent, 'Retired accounts (1)');
  assert.ok(drawn.indexOf(group) > drawn.indexOf(opened.cards[4]!));
  assert.ok(drawn.indexOf(group) < drawn.indexOf(opened.cards[5]!));

  // The group is shut until a reader opens it.
  assert.equal(group.tagName, 'summary');
  assert.equal(opened.dialog.find('details')[0]!.open, false);

  // Several accounts fold how each was shown and its dates behind a toggle, together.
  const fold = (card: Element) => card.find('button').find((b) => b.textContent === 'Details')!;
  const dates = (card: Element) => (card.find('dl')[0] as Element & { hidden?: boolean }).hidden;
  const carol = opened.cards[2]!;

  const method = (card: Element) =>
    (
      card.all().find((found) => found.className === 'muted method') as Element & {
        hidden?: boolean;
      }
    ).hidden;

  assert.equal(dates(carol), true);
  assert.equal(method(carol), true);
  assert.equal(fold(carol).attributes['aria-expanded'], 'false');

  // Its state and its verifier are read without opening anything.
  assert.deepEqual(
    carol.children
      .flatMap((child) => (child.className === 'summary' ? [child] : child.children))
      .map((child) => child.className || child.tagName),
    ['h3', 'a', 'muted reference', 'summary', 'bar', 'muted method', 'dl'],
  );

  fold(carol).listeners['click']![0]!({});
  assert.equal(dates(carol), false);
  assert.equal(method(carol), false);
  assert.equal(fold(carol).attributes['aria-expanded'], 'true');
  fold(carol).listeners['click']![0]!({});
  assert.equal(dates(carol), true);
  assert.equal(method(carol), true);

  // The one retired account has its group to itself, and so shows its dates.
  assert.equal(fold(opened.cards[5]!), undefined);

  const retired = opened.cards[5]!;

  assert.equal(retired.all().find((found) => found.className === 'state')!.textContent, 'Retired');

  // Its last proof and its retirement are two dated rows, and nothing says it ran out.
  assert.deepEqual(
    retired.find('dt').map((term) => term.textContent),
    ['Approved', 'Last verified', 'Retired'],
  );

  assert.equal(retired.find('svg')[1]!.attributes['class'], 'mark pending');

  // A stacked pill names them in the same order.
  const stacked = new Element();

  await client.mountBadges(stacked, { connectionIds: ids, stacked: true });
  assert.equal(pillText(stacked), '@dave@carol@erin@alice');
});

test('a lapsed preferred account does not lead, and an unused one leads only among unused', async () => {
  const { verily, cards } = await groupHarness({});

  const present = (records: unknown[]) => {
    const host = new Element();

    verily.presentConnections(host, records);

    return host;
  };

  const lapsed = present([
    linked('first', 'alice', 100, { mark: 'preferred', status: 'expired', expiresAt: 1 }),
    linked('second', 'bob', 200, { mark: 'unused' }),
    linked('third', 'carol', 300),
  ]);

  // It keeps its mark and its place in the dialog, to lead again once renewed.
  assert.equal(pillText(lapsed), '@carol+1');
  assert.deepEqual(handles((await cards(lapsed)).cards), ['alice', 'carol', 'bob']);

  assert.equal(
    pillText(
      present([
        linked('first', 'alice', 100, { mark: 'unused' }),
        linked('second', 'bob', 200, { mark: 'unused' }),
        linked('third', 'carol', 300, { status: 'expired', expiresAt: 1 }),
        linked('fourth', 'dave', 400, { status: 'retired', retiredAt: 5, expiresAt: 1 }),
      ]),
    ),
    '@alice+1',
  );

  // A retired account never leads while any other is shown, whatever became of the other.
  assert.match(
    pillText(
      present([
        linked('first', 'alice', 100, { status: 'retired', retiredAt: 5, expiresAt: 1 }),
        linked('second', 'bob', 200, { status: 'expired', expiresAt: 1 }),
      ]),
    ),
    /^@bobExpired$/,
  );
});

test('a badge with only retired accounts is a quiet pill of its own that opens the same dialog', async () => {
  const { verily, cards } = await groupHarness({});
  const host = new Element();

  verily.presentConnections(host, [
    linked('first', 'alice', 100, { status: 'retired', retiredAt: 700, expiresAt: 1 }),
    linked('second', 'bob', 200, { status: 'retired', retiredAt: 800, expiresAt: 1 }),
  ]);

  const pill = host.links()[0]!;

  // Named, with no count: neither the check that says verified nor the clock that says lapsed.
  assert.equal(pill.className, 'badge retired');
  assert.equal(pillText(host), '@aliceRetired');
  assert.match(pill.attributes['aria-label']!, /^GitHub @alice: Retired \| via: verifier\.test/);

  const [mark, , glyph] = host.find('svg');

  assert.equal(mark!.attributes['class'], 'mark pending');

  assert.deepEqual(
    mark!.find('path').map((path) => path.attributes['stroke']),
    ['currentColor', 'currentColor'],
  );

  assert.equal(glyph!.attributes['class'], 'glyph box');

  const opened = await cards(host);

  assert.deepEqual(handles(opened.cards), ['alice', 'bob']);
  assert.match(opened.dialog.textContent, /Retired accounts/);
});

test('a record that says it is retired without saying when, or carries an unknown mark, is not drawn', async () => {
  const { verily } = await groupHarness({});

  for (const overrides of [
    { status: 'retired' },
    { status: 'retired', retiredAt: 'yesterday' },
    { retiredAt: 5 },
    { mark: 'favourite' },
    { status: 'archived' },
  ]) {
    const host = new Element();

    verily.presentConnections(host, [linked('first', 'alice', 100, overrides)]);
    assert.equal(host.textContent, 'Unavailable', JSON.stringify(overrides));
  }
});

test('the order holds once a signed record checks, and follows a mark changed since', async () => {
  const mine = await signer(await generateSigningKey('verifier.test'));
  const at = (name: string) => `https://verifier.test/api/verily/connections/${name}`;

  const record = (id: string, handle: string, connectedAt: number, overrides: object = {}) =>
    linked(id, handle, connectedAt, { signedUrl: `${at(id)}?format=signed`, ...overrides });

  /** As the verifier signs it: without what stands now, and without the holder's mark. */
  const sign = (evidence: ReturnType<typeof linked>) => {
    const {
      status,
      signedUrl: _signedUrl,
      mark: _mark,
      retiredAt,
      ...rest
    } = evidence as ReturnType<typeof linked> & {
      signedUrl?: string;
      mark?: string;
      retiredAt?: number;
    };

    return mine.sign({
      type: 'verily-evidence',
      issuedAt: 1,
      ...rest,
      ...(status === 'retired' ? { version: 2, status, retiredAt } : { version: 1 }),
    } as never);
  };

  const first = record('first', 'alice', 100);
  const second = record('second', 'bob', 200, { mark: 'preferred' });
  const third = record('third', 'carol', 300, { mark: 'unused' });
  const fourth = record('fourth', 'dave', 400);
  const old = record('old', 'erin', 50, { status: 'retired', retiredAt: 700, expiresAt: 1 });

  const { verily, cards, body } = await groupHarness({
    keys: { keys: [mine.key] },
    first: await sign(first),
    second: await sign(second),
    third: await sign(third),
    fourth: await sign(fourth),
    old: await sign(old),
  });

  const settled = () => new Promise((resolve) => setTimeout(resolve, 120));

  const drawn = async (host: Element) => {
    for (const open of body.all().filter((found) => found.tagName === 'dialog')) open.remove();

    const opened = await cards(host);

    await settled();

    const accounts = opened.dialog.all().filter((found) => found.className.includes('account'));

    return {
      order: handles(accounts),
      signed: accounts.slice(1).map((card) => beside(card) === 'signed'),
      text: accounts.slice(1).map((card) => card.textContent),
    };
  };

  const host = new Element();

  verily.presentConnections(host, [first, second, third, fourth, old]);
  assert.equal(pillText(host), '@bob+3');

  // Every signature has checked by now, and each card is drawn from what was signed. The
  // marks are in no signed record, and are still what the cards are ordered by.
  await settled();
  assert.equal(pillText(host), '@bob+3');

  const before = await drawn(host);

  assert.deepEqual(before.order, ['bob', 'alice', 'dave', 'carol', 'erin']);
  assert.deepEqual(before.signed, [true, true, true, true, true]);
  assert.match(before.text[0]!, /Preferred/);
  assert.match(before.text[3]!, /No longer used/);
  assert.match(before.text[4]!, /Retired/);

  // The holder has since preferred another account and gone back to using the third. The
  // signed records kept from before say nothing of either, and the order follows the read.
  const changed = new Element();

  verily.presentConnections(changed, [
    first,
    { ...second, mark: undefined },
    { ...third, mark: undefined },
    { ...fourth, mark: 'preferred' },
    old,
  ]);

  assert.equal(pillText(changed), '@dave+3');

  const after = await drawn(changed);

  assert.deepEqual(after.order, ['dave', 'alice', 'bob', 'carol', 'erin']);
  assert.deepEqual(after.signed, [true, true, true, true, true]);
  assert.match(after.text[0]!, /Preferred/);
  assert.doesNotMatch(after.text.slice(1, 4).join(' '), /Preferred|No longer used/);

  // A mark is never taken from a signed document that carries one all the same.
  const smuggled = record('smuggled', 'alice', 100);

  const withMark = new Element();

  const other = await groupHarness({
    keys: { keys: [mine.key] },
    smuggled: await mine.sign({
      type: 'verily-evidence',
      version: 1,
      issuedAt: 1,
      ...(({ status: _status, signedUrl: _signedUrl, ...rest }) => rest)(
        smuggled as typeof smuggled & { signedUrl?: string },
      ),
      mark: 'preferred',
    } as never),
  });

  other.verily.presentConnections(withMark, [smuggled]);

  const read = await other.cards(withMark);

  await settled();

  const card = read.dialog.all().filter((found) => found.className.includes('account'))[1]!;

  assert.equal(beside(card), 'signed');
  assert.doesNotMatch(card.textContent, /Preferred/);
});

test('a page may start the details of several accounts open, and a reader may still shut them', async () => {
  const { verily, cards, polls } = await groupHarness({});
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const records = [linked('a', 'alice', 100), linked('b', 'bob', 200)];
  const host = new Element();

  verily.presentConnections(host, records, { detailsOpen: true });

  const { dialog } = await cards(host);
  const accounts = () => dialog.all().filter((e) => e.className.includes('account'));
  const fold = (card: Element) => card.find('button').find((b) => b.textContent === 'Details')!;
  const hidden = (card: Element) => (card.find('dl')[0] as Element & { hidden?: boolean }).hidden;

  assert.deepEqual(accounts().slice(1).map(hidden), [false, false]);
  assert.equal(fold(accounts()[1]!).attributes['aria-expanded'], 'true');

  // Shut by the reader, it stays shut when the cards are drawn again, and the other stays open.
  fold(accounts()[1]!).listeners['click']![0]!({});
  assert.deepEqual(accounts().slice(1).map(hidden), [true, false]);

  const before = accounts()[1];

  verily.presentConnections(host, [{ ...records[0]!, mark: 'unused' }, records[1]], {
    detailsOpen: true,
  });

  for (const poll of polls) poll();

  await settle();
  await settle();
  assert.notEqual(accounts()[2], before);
  assert.deepEqual(handles(accounts()), ['bob', 'alice']);
  assert.deepEqual(accounts().slice(1).map(hidden), [false, true]);
  dialog.close();

  // Without the choice, the same accounts start shut.
  const plain = new Element();

  verily.presentConnections(plain, records);
  assert.deepEqual((await cards(plain)).cards.slice(1).map(hidden), [true, true]);
});

test('the retired group starts open where no account in use is left to read', async () => {
  const { verily, cards, polls } = await groupHarness({});
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const past = { status: 'retired', retiredAt: 5, expiresAt: 1 };
  const host = new Element();

  verily.presentConnections(host, [linked('a', 'alice', 100, past)]);

  const { dialog } = await cards(host);
  const history = () => dialog.find('details')[0]!;

  // The one account is all there is, so it is in view, under what says it is retired.
  assert.equal(history().open, true);
  assert.equal(history().find('summary')[0]!.textContent, 'Retired accounts (1)');
  assert.equal(history().find('dl').length, 1);

  // Beside an account in use the group is shut again, having never been pressed.
  verily.presentConnections(host, [linked('a', 'alice', 100, past), linked('b', 'bob', 200)]);

  for (const poll of polls) poll();

  await settle();
  await settle();
  assert.equal(history().open, false);

  // Shut by the reader, it stays shut even once it is all there is.
  history().open = true;
  history().find('summary')[0]!.listeners['click']![0]!({});
  history().open = false;
  verily.presentConnections(host, [linked('a', 'alice', 100, past)]);

  for (const poll of polls) poll();

  await settle();
  await settle();
  assert.equal(history().open, false);
});

test("a holder's own dialog lists an account another way, and retires it only once asked again", async () => {
  const { defined, asked, cards } = await groupHarness({
    handoff: { token: 'vouched' },
    session: { session: 'opened' },
    mark: { ok: true },
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
    dispatched: { type: string; detail: unknown }[];
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const labels = (within: Element) => within.find('button').map((b) => b.textContent);

  const press = async (within: Element, text: string) => {
    within.find('button').find((b) => b.textContent === text)!.listeners['click']![0]!({});

    await settle();
    await settle();
  };

  const badge = new Badge();

  badge.attributes['backend-url'] = 'https://verifier.test/api/verily';
  badge.attributes['handoff-url'] = '/api/verily/handoff';

  badge.connections = [
    linked('a', 'alice', 100, { visibility: 'unlisted' }),
    // One account on two records, the earlier of which has run out.
    linked('b1', 'bob', 200, {
      visibility: 'unlisted',
      status: 'expired',
      expiresAt: 1,
      external: { id: 'ext-b', handle: 'bob', profileUrl: 'https://github.com/bob' },
    }),
    linked('b2', 'bob', 250, {
      visibility: 'unlisted',
      external: { id: 'ext-b', handle: 'bob', profileUrl: 'https://github.com/bob' },
    }),
    linked('c', 'carol', 300, { visibility: 'unlisted', status: 'revoked', revokedAt: 5 }),
    linked('d', 'dave', 400, {
      visibility: 'unlisted',
      status: 'retired',
      retiredAt: 5,
      expiresAt: 1,
    }),
  ];

  badge.connectedCallback();
  await settle();

  const { dialog } = await cards(badge);
  const accounts = () => dialog.all().filter((e) => e.className.includes('account'));

  assert.deepEqual(handles(accounts()), ['alice', 'bob', 'carol', 'dave']);

  // An ordinary account can be listed either way or retired, beside Renew and Remove.
  // Renew stays a button, and the rest sit in a menu its neighbour opens.
  assert.deepEqual(labels(accounts()[1]!), [
    'Details',
    'Renew',
    '',
    'Mark as preferred',
    'Mark as unused',
    'Retire',
    'Remove',
  ]);

  const more = accounts()[1]!.find('button')[2]! as Element & { popoverTargetElement?: Element };
  const menu = more.popoverTargetElement!;

  assert.equal(more.attributes['aria-label'], 'More actions');
  assert.equal(more.attributes['aria-haspopup'], 'menu');
  assert.equal(menu.attributes['popover'], 'auto');
  assert.equal(menu.attributes['role'], 'menu');

  // Removing is last in the menu, and set apart from the rest of it.
  assert.deepEqual(
    menu.children.map((child) => child.textContent || child.tagName),
    ['Mark as preferred', 'Mark as unused', 'Retire', 'hr', 'Remove'],
  );

  assert.ok(menu.find('button').every((choice) => choice.attributes['role'] === 'menuitem'));

  // A removed account has nothing left to do, and a retired one only Renew and Remove,
  // which are two buttons and no menu.
  assert.deepEqual(labels(accounts()[3]!), ['Details']);
  assert.deepEqual(labels(accounts()[4]!), ['Renew', 'Remove']);

  // What a reader opens stays open when the cards are drawn again under them.
  const hidden = (card: Element) => (card.find('dl')[0] as Element & { hidden?: boolean }).hidden;
  const history = () => dialog.find('details')[0]!;
  const bob = accounts()[2]!;

  await press(bob, 'Details');
  assert.equal(hidden(bob), false);
  // Pressing the heading opens the group, as the browser then does.
  history().find('summary')[0]!.listeners['click']![0]!({});
  history().open = true;

  await press(accounts()[2]!, 'Mark as preferred');

  assert.notEqual(accounts()[1], bob);
  assert.equal(hidden(accounts()[1]!), false);
  assert.equal(hidden(accounts()[2]!), true);
  assert.equal(history().open, true);

  assert.deepEqual(asked.slice(-3), ['handoff', 'session', 'mark']);

  assert.equal(
    JSON.stringify(badge.dispatched.at(-1)!.detail),
    '{"outcome":"marked","connectionId":"b1","as":"preferred"}',
  );

  // Shown as asked at once, before the page hands over new records: first, and saying so.
  assert.deepEqual(handles(accounts()), ['bob', 'alice', 'carol', 'dave']);
  assert.match(accounts()[1]!.textContent, /Preferred/);

  assert.deepEqual(labels(accounts()[1]!), [
    'Details',
    'Renew',
    '',
    'Mark as unused',
    'Mark as current',
    'Retire',
    'Remove',
  ]);

  // Preferring another moves the mark, as it does where it is kept.
  await press(accounts()[2]!, 'Mark as preferred');
  assert.deepEqual(handles(accounts()), ['alice', 'bob', 'carol', 'dave']);
  assert.doesNotMatch(accounts()[2]!.textContent, /Preferred/);

  // An unused account goes after every other still listed, removed ones included.
  await press(accounts()[1]!, 'Mark as unused');
  assert.deepEqual(handles(accounts()), ['bob', 'carol', 'alice', 'dave']);
  assert.match(accounts()[3]!.textContent, /No longer used/);

  await press(accounts()[3]!, 'Mark as current');
  assert.deepEqual(handles(accounts()), ['alice', 'bob', 'carol', 'dave']);
  assert.doesNotMatch(accounts()[1]!.textContent, /No longer used/);

  // Retiring says what it does first, and does nothing until asked again.
  const marked = asked.filter((id) => id === 'mark').length;

  await press(accounts()[2]!, 'Retire');

  assert.match(
    accounts()[2]!.textContent,
    /Retiring keeps this record as history\. It will no longer read as verified, and who can read it cannot be changed afterwards\./,
  );

  assert.deepEqual(labels(accounts()[2]!), ['Details', 'Cancel', 'Retire']);
  assert.equal(asked.filter((id) => id === 'mark').length, marked);

  await press(accounts()[2]!, 'Cancel');
  assert.equal(labels(accounts()[2]!).includes('Mark as preferred'), true);

  await press(accounts()[2]!, 'Retire');
  await press(accounts()[2]!, 'Retire');

  assert.equal(asked.filter((id) => id === 'mark').length, marked + 1);

  assert.equal(
    JSON.stringify(badge.dispatched.at(-1)!.detail),
    '{"outcome":"marked","connectionId":"b1","as":"retired"}',
  );

  // Both of its records are retired with it, so the card moves to the foot and stays there.
  assert.deepEqual(handles(accounts()), ['alice', 'carol', 'bob', 'dave']);

  assert.equal(
    accounts()[3]!
      .all()
      .find((e) => e.className === 'state')!.textContent,
    'Retired',
  );

  // Two retired accounts fold their dates as any two accounts do.
  assert.deepEqual(labels(accounts()[3]!), ['Details', 'Renew', 'Remove']);
});

test("Renew in a holder's own dialog renews the record its card is drawn from", async () => {
  const { defined, sent, cards, body } = await groupHarness({
    handoff: { token: 'vouched' },
    session: { session: 'opened' },
    methods: {
      siteName: 'site.test',
      verifierName: 'verifier.test',
      local: { heading: 'Account on site.test', value: 'Alice' },
      methods: [
        { provider: 'github', method: 'oauth', name: 'GitHub', action: 'Sign in with GitHub' },
        { provider: 'github', method: 'gist', name: 'GitHub', action: 'Publish a proof' },
        { provider: 'notes', method: 'gist', name: 'Notes', action: 'Publish a proof on Notes' },
      ],
    },
    sessions: {
      id: 'flow',
      phase: 'pending',
      provider: { id: 'github', name: 'GitHub', method: 'gist' },
      instructions: ['Publish this line:'],
      artifact: 'location',
    },
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
  };

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  const gist = [{ by: 'provider', method: 'gist', confirmedAt: 1, artifactUrl: 'https://x.test/' }];
  const badge = new Badge();

  badge.attributes['backend-url'] = 'https://verifier.test/api/verily';
  badge.attributes['handoff-url'] = '/api/verily/handoff';

  badge.connections = [
    linked('live', 'alice', 100, { visibility: 'unlisted' }),
    linked('old', 'bob', 200, {
      visibility: 'unlisted',
      status: 'retired',
      retiredAt: 5,
      expiresAt: 1,
      attestations: {
        local: { by: 'backend', method: 'declared', confirmedAt: 1 },
        external: gist,
      },
    }),
    // First shown by a method this holder is no longer offered.
    linked('lost', 'carol', 300, {
      visibility: 'unlisted',
      status: 'retired',
      retiredAt: 5,
      expiresAt: 1,
      attestations: {
        local: { by: 'backend', method: 'declared', confirmedAt: 1 },
        external: [{ by: 'provider', method: 'backlink', confirmedAt: 1 }],
      },
    }),
    linked('gone', 'dave', 400, { visibility: 'unlisted', status: 'revoked', revokedAt: 5 }),
    linked('kept', 'dave', 350, {
      visibility: 'unlisted',
      status: 'expired',
      expiresAt: 1,
      approvedAt: 1,
      external: { id: 'ext-gone', handle: 'dave', profileUrl: 'https://github.com/dave' },
    }),
  ];

  badge.connectedCallback();
  await settle();

  /** Presses Renew on one account's card, and returns the methods the next dialog offers. */
  const renew = async (handle: string) => {
    for (const open of body.all().filter((found) => found.tagName === 'dialog')) open.close();

    const opened = await cards(badge);

    opened.cards
      .find((card) => card.textContent.includes(`@${handle}`))!
      .find('button')
      .find((b) => b.textContent === 'Renew')!.listeners['click']![0]!({});

    await settle();
    await settle();

    const connect = body.all().find((found) => found.tagName === 'dialog' && found.open)!;
    const choices = connect.all().find((found) => found.className === 'choices')!;

    return { connect, offered: choices.find('button') };
  };

  /** Presses the last method offered, and returns what starting its flow sent. */
  const start = async (offered: Element[]) => {
    offered.at(-1)!.listeners['click']![0]!({});
    await settle();
    await settle();

    return sent.at(-1)!;
  };

  // A record that stands is renewed under its own id, by any method of its provider.
  const live = await renew('alice');

  assert.deepEqual(
    live.offered.map((b) => b.textContent),
    ['Sign in with GitHub', 'Publish a proof'],
  );

  assert.deepEqual(await start(live.offered), {
    kind: 'renew',
    connectionId: 'live',
    provider: 'github',
    method: 'gist',
  });

  // A retired one is offered the method it was first shown by, and nothing to back out to.
  const retired = await renew('bob');

  assert.deepEqual(
    retired.offered.map((b) => b.textContent),
    ['Publish a proof'],
  );

  assert.ok(!retired.connect.find('button').some((b) => b.textContent === '‹ All options'));

  assert.deepEqual(await start(retired.offered), {
    kind: 'renew',
    connectionId: 'old',
    provider: 'github',
    method: 'gist',
  });

  // Where that method is no longer offered, a new link is the way back.
  const lost = await renew('carol');

  assert.deepEqual(
    lost.offered.map((b) => b.textContent),
    ['Sign in with GitHub', 'Publish a proof'],
  );

  assert.deepEqual(await start(lost.offered), {
    kind: 'connect',
    provider: 'github',
    method: 'gist',
  });

  // A removed record cannot be renewed, so its account is connected again.
  assert.deepEqual(await start((await renew('dave')).offered), {
    kind: 'connect',
    provider: 'github',
    method: 'gist',
  });
});

test('a listing made in the dialog gives way to what the backend says next', async () => {
  const { defined, cards, polls } = await groupHarness({
    handoff: { token: 'vouched' },
    session: { session: 'opened' },
    mark: { ok: true },
  });

  const Badge = defined['verily-badge']! as unknown as new () => Element & {
    connectedCallback(): void;
    connections: unknown;
  };

  const settle = async () => {
    for (let turn = 0; turn < 4; turn++) await new Promise((resolve) => setTimeout(resolve, 0));
  };

  const alice = (overrides: object = {}) =>
    linked('a', 'alice', 100, { visibility: 'unlisted', ...overrides });

  const bob = (overrides: object = {}) =>
    linked('b', 'bob', 200, { visibility: 'unlisted', ...overrides });

  const badge = new Badge();

  badge.attributes['backend-url'] = 'https://verifier.test/api/verily';
  badge.attributes['handoff-url'] = '/api/verily/handoff';
  badge.connections = [alice(), bob()];
  badge.connectedCallback();
  await settle();

  const { dialog } = await cards(badge);
  const accounts = () => dialog.all().filter((e) => e.className.includes('account'));
  const card = (handle: string) => accounts().find((e) => e.textContent.includes(`@${handle}`))!;

  const press = async (handle: string, text: string) => {
    card(handle)
      .find('button')
      .find((b) => b.textContent === text)!.listeners['click']![0]!({});

    await settle();
  };

  /** The page hands over records it read again, and the dialog reads at its next check. */
  const handed = async (records: unknown[]) => {
    badge.connections = records;
    await settle();

    for (const poll of polls) poll();

    await settle();
  };

  const state = (handle: string) =>
    card(handle)
      .all()
      .find((e) => e.className === 'state')!.textContent;

  await press('alice', 'Mark as unused');
  await press('bob', 'Retire');
  await press('bob', 'Retire');

  assert.match(card('alice').textContent, /No longer used/);
  assert.equal(state('bob'), 'Retired');

  // Records read before the change landed say nothing new, and what was asked still shows.
  await handed([alice(), bob()]);
  assert.match(card('alice').textContent, /No longer used/);
  assert.equal(state('bob'), 'Retired');

  // The backend now says the holder preferred the first account from somewhere else, and
  // that the second is retired, as asked here.
  const retired = { status: 'retired', retiredAt: 5, expiresAt: 1 };

  await handed([alice({ mark: 'preferred' }), bob(retired)]);
  assert.match(card('alice').textContent, /Preferred/);
  assert.doesNotMatch(card('alice').textContent, /No longer used/);
  assert.equal(state('bob'), 'Retired');

  // Renewed elsewhere since: it is not drawn retired again by what was asked here before.
  await handed([alice({ mark: 'preferred' }), bob({ approvedAt: 950 })]);
  assert.equal(state('bob'), 'Verified');

  await handed([alice(), bob({ approvedAt: 950 })]);
  assert.doesNotMatch(card('alice').textContent, /Preferred|No longer used/);
});
