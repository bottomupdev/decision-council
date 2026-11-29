# Contributing

Report reproducible bugs or propose a focused change in [Discussions](https://github.com/bottomupdev/decision-council/discussions); issues are turned off. For security reports, follow [SECURITY.md](SECURITY.md). Use synthetic examples when discussing failures or adding fixtures.

Install Node.js 24 or later, then run `npm ci --ignore-scripts` and `npm test`. Include relevant test results with a pull request. Run the paid API pilot only with an account and spend limit that you control.

Maintainers can set the `SCRUB_TERMS` Actions secret to private product names or codenames separated by commas or newlines. The scrub runs on `main` and reports counts without printing matching terms, content, or paths. Run `node scripts/scrub.mjs` with the same environment variable to check a candidate locally before pushing.
