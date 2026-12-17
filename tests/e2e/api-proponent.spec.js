const { test, expect } = require('@playwright/test');

// Every /api/pipeline proponent route requires auth before touching the
// database (requireAuth rejects a missing/invalid Bearer token up front),
// so these are verifiable in CI without a live Supabase project.

test.describe('/api/pipeline proponent routes reject unauthenticated requests', () => {
  test('GET /external-funding-requests without auth is rejected', async ({ request }) => {
    const response = await request.get('/api/pipeline/external-funding-requests');
    expect([401, 403]).toContain(response.status());
  });

  test('POST /external-funding-requests without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/pipeline/external-funding-requests', { data: {} });
    expect([401, 403]).toContain(response.status());
  });

  test('PUT /external-funding-requests/:id/complete without auth is rejected', async ({ request }) => {
    const response = await request.put('/api/pipeline/external-funding-requests/00000000-0000-4000-8000-000000000000/complete', { data: {} });
    expect([401, 403]).toContain(response.status());
  });

  test('GET /my-proposals without auth is rejected', async ({ request }) => {
    const response = await request.get('/api/pipeline/my-proposals');
    expect([401, 403]).toContain(response.status());
  });

  test('POST /proposals without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/pipeline/proposals', { data: {} });
    expect([401, 403]).toContain(response.status());
  });

  test('POST /proposals/:id/post-aihr without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/pipeline/proposals/00000000-0000-4000-8000-000000000000/post-aihr', { data: {} });
    expect([401, 403]).toContain(response.status());
  });

  test('POST /proposals/:id/revisions without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/pipeline/proposals/00000000-0000-4000-8000-000000000000/revisions', { data: {} });
    expect([401, 403]).toContain(response.status());
  });

  test('POST /my-proposals/:id/revision-history/draft without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/pipeline/my-proposals/00000000-0000-4000-8000-000000000000/revision-history/draft', { data: {} });
    expect([401, 403]).toContain(response.status());
  });

  test('POST /my-proposals/:id/clarifications without auth is rejected', async ({ request }) => {
    const response = await request.post('/api/pipeline/my-proposals/00000000-0000-4000-8000-000000000000/clarifications', { data: {} });
    expect([401, 403]).toContain(response.status());
  });
});
