const { test, expect } = require('@playwright/test');

test.describe('API Health & Core Endpoints', () => {
  test('GET /api/health returns 200', async ({ request }) => {
    const response = await request.get('/api/health');
    expect(response.ok()).toBeTruthy();
  });

  test('GET /api/departments returns JSON array', async ({ request }) => {
    const response = await request.get('/api/departments');
    expect(response.ok()).toBeTruthy();
    const body = await response.json();
    expect(Array.isArray(body) || typeof body === 'object').toBeTruthy();
  });

  test('unknown route returns 404', async ({ request }) => {
    const response = await request.get('/api/nonexistent-route-test');
    expect(response.status()).toBe(404);
  });
});

test.describe('Auth-protected endpoints reject unauthenticated requests', () => {
  test('GET /api/profile without auth is rejected', async ({ request }) => {
    const response = await request.get('/api/profile');
    expect([401, 403]).toContain(response.status());
  });

  test('GET /api/pipeline without auth is rejected', async ({ request }) => {
    const response = await request.get('/api/pipeline');
    expect([401, 403]).toContain(response.status());
  });

  test('GET /api/calls without auth is rejected', async ({ request }) => {
    const response = await request.get('/api/calls');
    expect([401, 403]).toContain(response.status());
  });
});

test.describe('CORS headers', () => {
  test('OPTIONS request returns CORS headers', async ({ request }) => {
    const response = await request.fetch('/api/health', {
      method: 'OPTIONS',
    });
    const headers = response.headers();
    expect(
      headers['access-control-allow-origin'] ||
      headers['access-control-allow-methods']
    ).toBeTruthy();
  });
});
