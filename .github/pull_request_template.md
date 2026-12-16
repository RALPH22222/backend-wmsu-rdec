## Summary

<!-- Describe what this PR does and why. Link any related issues. -->

## Evidence

### Before

<!-- Screenshots, API responses, or logs showing current behavior. -->

```json
// Example: paste the API response before the change
```

### After

<!-- Screenshots, API responses, or logs showing new behavior. -->

```json
// Example: paste the API response after the change
```

## Merge Danger

<!-- List anything risky about this merge: breaking changes, migrations, env var additions, dependency upgrades, etc. Write "None" if this is a safe merge. -->

- [ ] This PR introduces breaking API changes
- [ ] This PR requires environment variable changes
- [ ] This PR modifies database schema or migrations
- [ ] This PR changes authentication/authorization logic

## Preview

<!-- Describe how to test this locally. -->

**Local testing:**
```bash
npm install
npm start
# Test endpoint: curl http://localhost:3000/...
```

## Pull Request Checklist

- [ ] Summary clearly describes the problem solved or feature added
- [ ] API changes include before & after evidence (responses, logs)
- [ ] `npm test` passes without failures
- [ ] E2E tests pass (`npm run test:e2e`)
- [ ] No breaking changes to existing API contracts (or documented above)
- [ ] Error handling covers edge cases
- [ ] No hardcoded secrets or credentials committed
- [ ] Database changes are backward-compatible or migration is included
