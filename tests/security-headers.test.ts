import assert from 'node:assert/strict';
import { test } from 'vitest';
import nextConfig from '../next.config.ts';

/* The policy once denied the microphone and location outright, and "Speak the
   entry" and the entry form's place both failed as if the owner had refused. */
test('the browser features the app uses are allowed for this site, and the rest denied', async () => {
  const [all] = await nextConfig.headers!();
  const policy = all!.headers.find((h) => h.key === 'Permissions-Policy')!.value;
  assert.match(policy, /microphone=\(self\)/);
  assert.match(policy, /geolocation=\(self\)/);
  assert.match(policy, /camera=\(\)/);
});
