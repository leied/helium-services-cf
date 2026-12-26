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

You need Node 24.7 or newer, and pnpm.

1. **Deploy.** This creates the DNS record and certificate as well.

   ```sh
   cd cloudflare
   pnpm install
   pnpm wrangler login    # unless you are logged in already
   pnpm run deploy
   ```

2. **Create the secrets.** Existing ones are never replaced, so running it again
   does no harm.

   ```sh
   pnpm secrets
   ```

3. **Check.** The certificate can take a few minutes. The first shows when the
   static files were made, the second says `204`.

   ```sh
   curl https://helium.services.edlei.dev/status.json
   curl -o /dev/null -w '%{http_code}\n' https://helium.services.edlei.dev/push/healthcheck
   ```

4. **Let push messages through your firewall.** They come from the servers of
   websites, mostly in data centers, and those can't solve a challenge. In the
   Cloudflare dashboard, go to Security → Security rules and create a custom rule:
   - Expression: `http.host eq "helium.services.edlei.dev"`
   - Action: Skip, with "All remaining custom rules", "Browser Integrity Check"
     and "Security Level" selected
   - Order: before any rule that challenges data centers, countries or bots

   Bot Fight Mode can't be skipped, so that has to stay off.

5. **Let GitHub do it from now on.** Without this the lists never change.
   - Create an API token on Cloudflare from the "Edit Cloudflare Workers"
     template, for your account and the zone `edlei.dev` only.
   - In the repo, under Settings → Secrets and variables → Actions, add it as
     `CLOUDFLARE_API_TOKEN`, and your account id as `CLOUDFLARE_ACCOUNT_ID`.
   - Under Actions, run the `cloudflare` workflow once. Until the token is there
     it only tests and builds, without deploying.
   - Disable the `images` workflow. It builds upstream's Docker images whenever
     their code changes, which nothing here uses.

6. **Point Helium here**, in `helium://settings/privacy/services`:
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
pnpm sync    # fetch, merge, test
git push
```

GitHub's "Sync fork" button works too, the workflow then runs the tests before
it deploys.

Most of what upstream changes arrives this way: the filter list manifest and its
code, dictionaries, the key which Google signs updates with, and much of the push
server. The extension proxy (Rust), the nginx config and parts of the push server
had to be rewritten. If upstream changes those, both ways of updating tell you:

```sh
pnpm check:upstream           # which files changed
pnpm check:upstream --diff    # how
pnpm check:upstream --done    # once that's taken care of, then commit
```

GitHub stops scheduled workflows in public repos after 60 days without a commit,
and sends an email first. Merging from upstream now and then prevents that.
`/status.json` tells you if it happened.

## Good to know

**Limits.** The Free plan allows 100,000 requests a day for the whole account,
and 10 ms of CPU time each. Static files don't count. For push, storage runs out
first, at around 25,000 messages a day.

**Strangers.** Helium can't send a password, so anyone who knows the address can
use this instance. Each address may make 120 requests a minute, and 300 to the
push server, see `ratelimits` in the wrangler configs. That protects Google and
Helium's server from being flooded through you. It doesn't protect the daily limit,
because refused requests count too.

**Privacy.** No requests are logged. Google and the filter list hosts don't see
your IP address or cookies. But an instance only you use can't hide you in a crowd
the way Helium's does:

- Cloudflare adds `CF-Worker: edlei.dev` to everything a Worker requests, so
  everyone it talks to sees the domain.
- Extensions of others are mixed into update checks, but here the only others are
  your own from earlier.
- Component files are downloaded straight from Helium's server.

**Push.** Helium keeps a connection to `/push/` open, and gives each website you
allow an address below it. The website sends its messages there, and they are
passed on over that connection.

- The website encrypts every message for your browser, and only your browser has
  the key. Neither this server nor Cloudflare can read them. What they can tell is
  which browser gets a message, when, and how large it is.
- Others who use this server only get their own messages. A browser proves who it
  is with an id signed with `MINIPUSH_HMAC_SECRET`.
- Messages are deleted once your browser has confirmed them. If it isn't running,
  they are kept for 30 seconds and then lost, like upstream does. Set
  `MINIPUSH_MAX_TTL_SECONDS` in [wrangler.push.jsonc](wrangler.push.jsonc) to keep
  them longer.

**Filter lists.** Lists over 25 MiB don't fit into a static file and are fetched
when asked for. That's currently one, `urlhaus-1`. If more than a fifth of all
lists can't be downloaded, the build fails and the last deployment stays.

## Development

```sh
pnpm build       # static files, into .wrangler/static
pnpm check       # types
pnpm test        # runs both Workers locally, without network access
pnpm dev         # helium-services on :8787
pnpm dev:push    # helium-push on :8788, needs its secrets in .dev.vars
```
