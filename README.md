# @flydotio/sprites-eve

Run [eve](https://eve.dev) agent sandboxes on [Sprites](https://fly.io/sprites). Each eve session gets its own Sprite: commands and file tools run in it, it pauses when the session goes quiet, and it is deleted when the session ends.

**Requires Sprites 2.** This package supports provider-backed Sprites (Sprites 2) only. eve builds an agent's template once and starts every session from it; here that is a checkpoint forked for each session, and legacy Sprites cannot fork. See [Templates](#templates).

**Status: prototype.** It passes a smoke test against the real Sprites API, and the example agent in `examples/agent` has run real eve sessions on it, under both `eve dev` and a built server, driven by a scripted stand-in model. On `eve@1.1.0` it has also run a session driven by Claude under `eve dev`, and on `eve@1.9.0` the smoke test and both example runs pass. See [What is not verified](#what-is-not-verified).

## Install

```bash
npm install @flydotio/sprites-eve
```

`eve` 1.1.0 or later is a peer dependency.

## Use

```ts
// agent/sandbox.ts
import { defineSandbox } from "eve/sandbox";
import { SpritesSandbox } from "@flydotio/sprites-eve";

export const environment = SpritesSandbox.environment();

export default defineSandbox(() => environment.open({ networkPolicy: "deny-all" }));
```

Set `SPRITES_TOKEN` where `eve build` and the agent run.

Keep the Sprites SDK out of eve's bundle, or the agent fails to load with `Cannot find module '../package.json'`:

```ts
// agent/agent.ts
export default defineAgent({
  model: "...",
  build: { externalDependencies: ["@fly/sprites"] },
});
```

| Environment option | Default | |
|---|---|---|
| `token` | `SPRITES_TOKEN` | Sprites API token |
| `namespace` | `"eve"` | Prefix for every Sprite name, so agents sharing an organization don't collide |
| `workspaceRoot` | `/workspace` | Where commands start; created if missing |
| `env` | `{}` | Variables set on every command |
| `suspendOnStop` | `false` | Suspend on `sandbox.stop()` instead of waiting for the Sprite to pause itself |
| `idleTimeoutMs` | `300000` | eve's own option: how long a session stays idle before eve suspends its Sprite. `false` leaves the Sprite to pause itself |
| `baseURL` | `https://api.sprites.dev` | |

`open()` takes `networkPolicy`, and the sandbox has `setNetworkPolicy()`. Both accept `"allow-all"`, `"deny-all"` or `{ allow: [...domains] }`. Sprites filter egress by domain, so subnets and per-request rules throw.

## How it maps

| eve | Sprites |
|---|---|
| `start` | Create the Sprite `<namespace>-<hash of session id>`, or fork it from the template; a name that already exists is reused |
| `resume` | Look the Sprite up; a missing one starts the session fresh |
| `onSessionIdle` | Suspend the Sprite. One that is already paused, suspended or gone is left as it is |
| `onSessionEnd` | Delete the Sprite |
| `spawn` | `bash -lc` over the exec WebSocket |
| `readFile`, `writeFiles`, `removePath` | Commands over exec (`cat`, `rm`), not the filesystem API |
| `stop` | Nothing by default: a Sprite pauses about 30 seconds after its last activity and keeps its files |
| `prepare` | See below |

Files go through exec because the filesystem API does not do the job on provider-backed Sprites: its read and delete paths answer 502, and its write creates files owned by root, which the agent's own commands (run as `sprite`) could not then change. Exec writes as that user.

## Templates

eve bakes an agent's workspace files, skills and `prepare` step into a template at build time, and expects each session's sandbox to start from it. `prepare` runs once for each template, never once for each session.

- An agent with none of those gets a blank Sprite per session.
- Otherwise `prepare` seeds a template Sprite, checkpoints it, and each session forks that checkpoint.

The template Sprite (`<namespace>-tpl-<key>`) is kept, asleep, for as long as sessions fork from it. Nothing deletes old templates yet.

Fork is why the package needs Sprites 2. On a legacy Sprite the build succeeds and the first session fails with an error that says fork is missing. Nothing here has been run on legacy Sprites, and there is no plan to support them.

## What is not verified

- A language model driving a built server. Claude has driven the example only under `eve dev`; built-server runs used the scripted model.
- A deployment to Vercel. The example has run only locally, where `externalDependencies` resolves the SDK from `node_modules`.
- `suspendOnStop`, and fork limits when many sessions fork one checkpoint.

## Known gaps

- A network policy is applied just after the Sprite is created. If applying it fails, the Sprite is deleted; a process crash between the two leaves it unrestricted.
- `writeFiles` runs one command per file, eight at a time. Large seeds will be slow.
- `readFile` buffers the whole file.
- Command environment variables travel in the exec URL's query string, as the SDK sends them.
- No retention limit for keyed tool sessions, so `toolSessions` is off.
- Nothing deletes old template Sprites.

## Found along the way

- `@fly/sprites` `updateNetworkPolicy` throws on success against provider-backed Sprites: it accepts only 204 and they answer 200. This package calls the endpoint directly.
- `@fly/sprites` reads `../package.json` when it loads, which breaks in any bundle, hence the `externalDependencies` setting above.
- Creating a Sprite sometimes answers 500 shortly after another was deleted. Create is retried, since creating by name is an upsert here.

## Develop

Node 24 or later.

```bash
npm install
npm run typecheck
npm test
```

## Example

`examples/agent` is a minimal eve agent on this provider, with a workspace seed file and a prepare step so it goes through the template and fork path. Without `ANTHROPIC_API_KEY` it uses the scripted model.

The example installs this package from a tarball, as an outside project would, so pack it first:

```bash
npm install
npm run example:install
cd examples/agent
SPRITES_TOKEN=... npx eve dev --no-ui --port 2917
```

Then, in another terminal, `node run.ts` runs one session of two turns and ends it, which deletes the session's Sprite. The template Sprite `eve-example-tpl-<key>` stays until you delete it.

## Smoke test

The smoke test runs against the real API. It creates three Sprites in the token's organization (a session, a template and a fork) and deletes them:

```bash
SPRITES_TOKEN=... node scripts/smoke.ts
```

## Release

Bump `version` in `package.json` on `main`, then publish from a clean checkout:

```bash
npm ci
npm run build
npm publish
```

## Security

Report vulnerabilities to security@fly.io, not in a public issue. See [Fly.io's security policy](https://docs.fly.io/security).

## License

[MIT](LICENSE)
