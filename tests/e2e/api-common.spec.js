const { test, expect } = require('@playwright/test');

// Department and legal-document routes hit Supabase directly with no mock/fallback
// path, so they can only be verified against a real (or seeded test) database.
// CI runs with dummy Supabase credentials, so those routes are out of scope here;
// this file covers only what's verifiable without live data: auth gating.

test.describe('/api/legal/agree requires auth', () => {
  test('POST without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/legal/agree', { data: { documentId: 'any' } });
    expect([401, 403]).toContain(response.status());
  });
});

test.describe('/api/notifications requires auth', () => {
  test('GET without auth is rejected', async ({ request }) => {
    const response = await request.get('/api/notifications');
    expect([401, 403]).toContain(response.status());
  });

  test('POST /api/notifications/read without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/notifications/read', { data: { ids: [] } });
    expect([401, 403]).toContain(response.status());
  });
});
