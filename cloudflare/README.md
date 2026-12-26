# helium-services on Cloudflare

Runs [helium-services](../README.md) on the Cloudflare Workers **Free** plan, at
`helium.services.edlei.dev`. No servers, containers or R2.

| Path | What | How |
| --- | --- | --- |
| `/ubo/` | uBlock Origin filter lists | static files, the rest fetched live |
| `/dict/` | spellcheck dictionaries | static files |
| `/bangs.json` | !bangs | static file |
| `/ext/` | extension updates, downloads, store snippets | Worker |
| `/com` | component updates | Worker, passes them on to Helium's server |
| `/push/` | web push | Worker and a Durable Object |
| `/status.json` | when the static files were made, and what's missing | static file |

There are two Workers: `helium-services` ([wrangler.jsonc](wrangler.jsonc)) and
`helium-push` ([wrangler.push.jsonc](wrangler.push.jsonc)). A
[GitHub workflow](../.github/workflows/cloudflare.yml) rebuilds the static files
every four hours and deploys the first one. The second is only deployed when the
code changes.

Left out on purpose:

- **Crash reports.** Turn them off in Helium, or they go to Helium's server.
- **Browser updates.** Helium has the address of its update server built in, so
  they work as always, but can't be pointed here or at GitHub.
- **The connectivity check.** It has a fixed address of its own too. Turn off
  "Detect network sign-in pages" if you don't want it.

## Setup

You need Node 24.7 or newer.

1. **Deploy.** This creates the DNS record and certificate as well.

   ```sh
   cd cloudflare
   npm ci
   npx wrangler login    # unless you are logged in already
   npm run deploy
   ```

2. **Create the secrets.** Existing ones are never replaced, so running it again
   does no harm.

   ```sh
   npm run setup
   ```

3. **Check.** The certificate can take a few minutes. The first shows when the
   static files were made, the second says `204`.

   ```sh
   curl https://helium.services.edlei.dev/status.json
   curl -o /dev/null -w '%{http_code}\n' https://helium.services.edlei.dev/push/healthcheck
   ```

4. **Let GitHub do it from now on.** Without this the lists never change.
   - Create an API token on Cloudflare from the "Edit Cloudflare Workers"
     template, for your account and the zone `edlei.dev` only.
   - In the repo, under Settings → Secrets and variables → Actions, add it as
     `CLOUDFLARE_API_TOKEN`, and your account id as `CLOUDFLARE_ACCOUNT_ID`.
   - Under Actions, run the `cloudflare` workflow once. Until the token is there
     it only tests and builds, without deploying.
   - Disable the `images` workflow. It builds upstream's Docker images whenever
     their code changes, which nothing here uses.

5. **Point Helium here**, in `helium://settings/privacy/services`:
   - "Use your own instance of Helium services":
     `https://helium.services.edlei.dev`
   - "Allow receiving push notifications" → "Other":
     `wss://helium.services.edlei.dev/push/`

   Websites have to subscribe to notifications again after changing the push
   server. Many do so by themselves the next time you visit.

### Things that must not change

Every push subscription is tied to `MINIPUSH_HMAC_SECRET`,
`MINIPUSH_ENDPOINT_SECRET` and `MINIPUSH_BASE_URL`. Change one and websites have
to subscribe again. Cloudflare never shows secrets again, so deleting the
`helium-push` Worker loses them.

To use another hostname, change it in both wrangler configs before the first
deployment.

## Updating from upstream

Everything for Cloudflare is in this folder and that one workflow. None of
upstream's files were changed, so merging doesn't cause conflicts.

```sh
cd cloudflare
npm run sync    # fetch, merge, test
git push
```

GitHub's "Sync fork" button works too, the workflow then runs the tests before
it deploys.

Most of what upstream changes arrives this way: the filter list manifest and its
code, dictionaries, the key which Google signs updates with, and much of the push
server. The extension proxy (Rust), the nginx config and parts of the push server
had to be rewritten. If upstream changes those, both ways of updating tell you:

```sh
npm run check:upstream              # which files changed
npm run check:upstream -- --diff    # how
npm run check:upstream -- --done    # once that's taken care of, then commit
```

GitHub stops scheduled workflows in public repos after 60 days without a commit,
and sends an email first. Merging from upstream now and then prevents that.
`/status.json` tells you if it happened.

## Good to know

**Limits.** The Free plan allows 100,000 requests a day for the whole account,
and 10 ms of CPU time each. Static files don't count. For push, storage runs out
first, at around 25,000 messages a day. Anyone who knows the address can use this
instance, and uses up those limits too.

**Privacy.** Nothing is logged. Google and the filter list hosts don't see your IP
address or cookies. But an instance only you use can't hide you in a crowd the
way Helium's does:

- Cloudflare adds `CF-Worker: edlei.dev` to everything a Worker requests, so
  everyone it talks to sees the domain.
- Extensions of others are mixed into update checks, but here the only others are
  your own from earlier.
- Component files are downloaded straight from Helium's server.

**Push.** Messages for a browser which isn't running are kept for 30 seconds, like
upstream does. Set `MINIPUSH_MAX_TTL_SECONDS` in
[wrangler.push.jsonc](wrangler.push.jsonc) to keep them longer. They are stored on
Cloudflare until then. Their content is encrypted, who gets one and when isn't.

**Filter lists.** Lists over 25 MiB don't fit into a static file and are fetched
when asked for. That's currently one, `urlhaus-1`. If more than a fifth of all
lists can't be downloaded, the build fails and the last deployment stays.

## Development

```sh
npm run build       # static files, into .wrangler/static
npm run check       # types
npm test            # runs both Workers locally, without network access
npm run dev         # helium-services on :8787
npm run dev:push    # helium-push on :8788, needs its secrets in .dev.vars
```
