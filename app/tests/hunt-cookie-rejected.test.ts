/**
 * L1.8 / D6 — /api/hunt must refuse a logged-in LinkedIn session cookie.
 *
 * Before this change the route took a LinkedIn session cookie from the request
 * body and forwarded it into huntExecutives, whose stealth branch injected it
 * into a headless browser. That path is gone:
 *
 *  - the route now refuses any cookie-like credential in the body with the
 *    named error SESSION_COOKIE_REJECTED, before the hunter runs;
 *  - huntExecutives() takes no cookie parameter at all, so there is nothing
 *    left to forward.
 *
 * Positive control: the same route still validates and serves cookie-less
 * requests, so the 400 is specific to the credential and not a blanket block
 * on indexed discovery.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { getSharedToken } from './shared-auth';

import { harnessApiUrl } from './harness-target';
const API_URL = harnessApiUrl();

describe('D6 — /api/hunt rejects a LinkedIn session cookie', () => {
  it('returns SESSION_COOKIE_REJECTED when a cookie is supplied in the body', async () => {
    const token = getSharedToken();

    const res = await request(API_URL)
      .post('/api/hunt')
      .set('Authorization', `Bearer ${token}`)
      .send({ domain: 'sabic.com', linkedinCookie: 'FAKE_SESSION_COOKIE_DO_NOT_USE' });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('SESSION_COOKIE_REJECTED');
    // Refused before the hunter runs: nothing discovered, no stealth branch.
    expect(res.body.executives).toBeUndefined();
    expect(res.body.method).toBeUndefined();

    // Positive control: no cookie, malformed domain ("-nodot.com" fails the
    // route's validator on its first character) → the ordinary domain error,
    // proving the route is alive and the block is cookie-specific.
    const noCookie = await request(API_URL)
      .post('/api/hunt')
      .set('Authorization', `Bearer ${token}`)
      .send({ domain: '-nodot.com' });

    expect(noCookie.status).toBe(400);
    expect(noCookie.body.error).not.toBe('SESSION_COOKIE_REJECTED');
  }, 15_000);
});
