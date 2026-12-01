import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryInstance } from './helpers.js';

test('/privacy names the host and links the contact', async () => {
  const f = memoryInstance({ privacyContact: 'privacy@instance.test' });
  const page = await (await f.request('/privacy')).text();

  assert.match(page, /instance\.test checks that an account belongs/);
  assert.match(page, /From the provider you sign in with, it reads/);
  assert.match(page, /<a href="mailto:privacy@instance\.test">privacy@instance\.test<\/a>/);
  assert.match(page, /Each relay log entry is\s+deleted 90 days after the relay\./);
});

test('/privacy leaves out the contact when none is set', async () => {
  const page = await (await memoryInstance().request('/privacy')).text();

  assert.doesNotMatch(page, /Contact/);
});
