## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix
- [ ] New feature or capability pack
- [ ] Performance / memory / scale optimization
- [ ] Refactor or cleanup
- [ ] Documentation / CI

## Verification Checklist

- [ ] `npm run typecheck` passes with zero errors
- [ ] `npm run build` succeeds cleanly
- [ ] `npm test` passes (all Vitest suites green)
- [ ] Hexagonal boundaries preserved (`src/core/` has no direct adapter imports)
- [ ] All new in-memory caches/queues are strictly bounded
