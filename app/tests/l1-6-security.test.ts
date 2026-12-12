import { describe, beforeAll, it, expect } from 'vitest';
import request from 'supertest';
import { app, signTarget } from '../server.ts';

const API = request(app);

describe('L1.6: preferences allowlist + signed click tokens', () => {
  let token = '';

  beforeAll(async () => {
    const email = `l16_${Date.now()}_${Math.random().toString(36).slice(2)}@leadjin-test.com`;
    const password = 'TestPassword' + '123!';
    const reg = await API.post('/api/auth/register').send({ email, password });
    token = reg.body.token || '';
    if (!token) {
      const lg = await API.post('/api/auth/login').send({ email, password });
      token = lg.body.token || '';
    }
    expect(token).toBeTruthy();
  });

  describe('PUT /api/user/preferences', () => {
    it('rejects unknown preference keys with named 400', async () => {
      const res = await API.put('/api/user/preferences')
        .set('Authorization', `Bearer ${token}`)
        .send({ theme: 'dark', not_a_real_preference: 1 });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('PREFERENCE_UNKNOWN_KEY');
      expect(Array.isArray(res.body.keys) && res.body.keys.includes('not_a_real_preference')).toBe(true);
    });

    it('accepts allowlisted keys and persists them', async () => {
      const res = await API.put('/api/user/preferences')
        .set('Authorization', `Bearer ${token}`)
        .send({ language: 'ar', notifications_email: false });
      expect(res.status).toBe(200);
      expect(res.body.saved).toBe(true);

      const getRes = await API.get('/api/user/preferences').set('Authorization', `Bearer ${token}`);
      expect(getRes.status).toBe(200);
      expect(getRes.body.language).toBe('ar');
      expect(getRes.body.notifications_email).toBe(false);
    });
  });

  describe('GET /api/email/track/:id/click (open-redirect protection)', () => {
    it('rejects raw https open-redirect attempt', async () => {
      const res = await API.get('/api/email/track/1/click?url=https://evil.example');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CLICK_TOKEN_MISSING');
    });

    it('rejects protocol-relative open-redirect attempt', async () => {
      const res = await API.get('/api/email/track/1/click?url=//evil.example');
      expect(res.status).toBe(400);
    });

    it('rejects javascript: open-redirect attempt', async () => {
      const res = await API.get('/api/email/track/1/click?url=javascript:alert(1)');
      expect(res.status).toBe(400);
    });

    it('rejects missing click token', async () => {
      const res = await API.get('/api/email/track/1/click');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CLICK_TOKEN_MISSING');
    });

    it('rejects tampered click token', async () => {
      const good = signTarget('https://example.com/lead');
      const payload = JSON.parse(Buffer.from(good, 'base64url').toString('utf8'));
      payload.t = 'https://evil.example'; // retarget without re-signing
      const tampered = Buffer.from(JSON.stringify(payload)).toString('base64url');
      const res = await API.get('/api/email/track/1/click').query({ t: tampered });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CLICK_TOKEN_TAMPERED');
    });

    it('rejects malformed click token', async () => {
      const res = await API.get('/api/email/track/1/click').query({ t: 'not-a-valid-token' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CLICK_TOKEN_INVALID');
    });

    it('rejects signed non-http(s) target', async () => {
      const res = await API.get('/api/email/track/1/click').query({ t: signTarget('javascript:alert(1)') });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CLICK_TARGET_UNSAFE');
    });

    it('redirects to a valid signed target', async () => {
      const target = 'https://example.com/lead?id=42';
      const res = await API.get('/api/email/track/1/click').query({ t: signTarget(target) });
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(target);
    });
  });
});
