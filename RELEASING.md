# Releasing

`sprites-eve` is published to npm as
[`@flydotio/sprites-eve`](https://www.npmjs.com/package/@flydotio/sprites-eve).

`.github/workflows/publish.yml` publishes to npm when a GitHub release is
published. It authenticates with npm trusted publishing (OIDC), so there is no
npm token in this repository. Do not add an `NPM_TOKEN` secret.

## First release

Trusted publishing can only be configured on a package that already exists, so
the first version is published by hand.

1. From a clean, reviewed `main` checkout, run `npm ci`, `npm run typecheck`,
   `npm test` and `npm run build`.
2. As a member of the `flydotio` npm organization, run
   `npm publish --access public`.
3. In the npm package settings for `@flydotio/sprites-eve`, add a GitHub
   Actions trusted publisher: organization `superfly`, repository
   `sprites-eve`, workflow filename `publish.yml`, no environment.
4. Under publishing access, require two-factor authentication and disallow
   tokens, so only the trusted publisher can release.

## Later releases

1. Update `version` in `package.json` and `package-lock.json`
   (`npm version <x.y.z> --no-git-tag-version`).
2. Open and merge a pull request after CI passes.
3. Publish a GitHub release whose tag is exactly `v<package-version>`. The
   workflow rejects any other tag, runs the checks and publishes to npm with
   provenance.
