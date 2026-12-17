# atproto-space-push-relay

[![CI](https://github.com/Garbolino/atproto-space-push-relay/actions/workflows/ci.yml/badge.svg)](https://github.com/Garbolino/atproto-space-push-relay/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Blind push notification relay for **AT Protocol Spaces**. It turns a Space's server-to-server update webhook into a wake-up on the user's device, without seeing any Space content.

A Space host PDS announces writes by calling `com.atproto.space.notifySpaceUpdate` on an HTTPS endpoint. A phone or a browser tab cannot receive that call, and the registration expires with the Space credential (**10 minutes** by default). This relay receives the webhook on the app's behalf and fans it out to:

* **Web Push** (iOS, Android, desktop browsers) as a zero-payload wake-up, or, when the writer opts in, carrying a preview the app has already end-to-end encrypted ([details](#optional-end-to-end-encrypted-previews)),
* **UnifiedPush** distributors,
* **HMAC-signed webhooks**.

It runs as a small Cloudflare Worker (a few KiB gzipped, free plan compatible) with one Durable Object per Space. The core has no runtime dependencies and also runs on Bun, Deno, or Node.

> **Status: experimental (0.1.x).** ATProto Spaces and `@atproto/lex-space` are young and still changing. Read [Running a public instance](#running-a-public-instance) before you expose a deployment to the internet.

## How it works

```mermaid
sequenceDiagram
    participant App as App / Browser PWA
    participant Relay as atproto-space-push-relay
    participant PDS as Space host PDS
    participant Push as APNs / FCM / UnifiedPush

    App->>Relay: POST /api/v1/spaces/register { space }
    Relay-->>App: { notify: { endpoint, token }, manageToken }
    App->>Relay: POST /api/v1/spaces/subscriptions (Bearer manageToken)
    App->>PDS: authorizeSpaceSync with notify (via @atproto/lex-space)
    PDS->>Relay: POST /xrpc/com.atproto.space.confirmRegistration
    Relay-->>PDS: { challenge }

    Note over PDS,Push: Later, when an authorized member writes to the Space
    PDS->>Relay: POST /xrpc/com.atproto.space.notifySpaceUpdate (repoWrite)
    Relay->>Push: Zero-payload wake-up (RFC 8030, VAPID ES256)
    Push-->>App: Wake-up
    App->>PDS: Fetch and decrypt the new records
```

The relay holds two random 192-bit tokens per Space:

| Token | Who holds it | What it allows |
| :--- | :--- | :--- |
| `notify.token` | The Space host PDS, and any writer that renews the registration | Confirming the registration and delivering updates |
| `manageToken` | The app only | Adding or removing push targets, configuring renewal, sending a test push |

## Quick start

```bash
git clone https://github.com/Garbolino/atproto-space-push-relay.git
cd atproto-space-push-relay
bun install

bun run demo        # end-to-end protocol demo, no accounts needed
bun run dev         # local relay on http://localhost:8787
```

`bun run dev` keeps registrations in memory and has no VAPID keys, so it is good for exercising the API and webhook targets, not for real Web Push delivery.

To check a change: `bun run test`, `bun run typecheck`, and `bun run check`.

## Deploy to Cloudflare Workers

The Worker uses SQLite-backed Durable Objects (`new_sqlite_classes` in [packages/cloudflare/wrangler.toml](packages/cloudflare/wrangler.toml)), which are available on the Workers Free plan.

1. **Deploy the Worker.**

   ```bash
   cd packages/cloudflare
   bunx wrangler login
   bunx wrangler deploy
   ```

   Wrangler prints the URL, for example `https://atproto-space-push-relay.<subdomain>.workers.dev`.

2. **Generate VAPID keys and store them as secrets.** Web Push needs them. UnifiedPush and webhook targets work without.

   ```bash
   # From the repository root. Prints the keys to the terminal: do not commit them.
   bun run generate-vapid

   # From packages/cloudflare
   bunx wrangler secret put VAPID_SUBJECT
   bunx wrangler secret put VAPID_PUBLIC_KEY
   bunx wrangler secret put VAPID_PRIVATE_KEY_JWK
   ```

3. **Check the deployment.**

   ```bash
   curl https://atproto-space-push-relay.<subdomain>.workers.dev/health
   # {"ok":true,"service":"atproto-space-push-relay","runtime":"cloudflare","vapidPublicKey":"B..."}
   ```

### Configuration

| Name | Kind | Required | Purpose |
| :--- | :--- | :--- | :--- |
| `VAPID_SUBJECT` | Secret | For Web Push | Contact for push services: a `mailto:` address or an `https:` URL |
| `VAPID_PUBLIC_KEY` | Secret | For Web Push | Base64url uncompressed P-256 public key. Served on `GET /health` |
| `VAPID_PRIVATE_KEY_JWK` | Secret | For Web Push | The P-256 private key as a JSON-serialized JWK |
| `ALLOWED_AUTHORITY_DIDS` | Secret / Var | No | Comma-separated DIDs allowed to register Spaces. If unset, any valid Space URI can register |
| `PUBLIC_BASE_URL` | Var | No | The relay's public origin. Defaults to the origin of the incoming request. Set it when the relay sits behind a custom domain or a reverse proxy |
| `PREVIEW_GRACE_MS` | Var | No | Milliseconds (max 5000) a `repoWrite` waits for its writer's preview, so the device gets one push that already carries it. Unset or `0` keeps pure zero-payload wake-ups. See [Optional end-to-end encrypted previews](#optional-end-to-end-encrypted-previews) |

## Integrating with `@atproto/lex-space`

```ts
import { SpaceClient, SpaceRef } from '@atproto/lex-space'

const RELAY_URL = 'https://atproto-space-push-relay.<subdomain>.workers.dev'
const spaceUri = 'at:space/did:plc:.../com.example.chat/general'

// 1. Register the Space. Keep `manageToken` in your app's encrypted storage:
//    other devices of the same user need it to add their own push targets.
const reg = await fetch(`${RELAY_URL}/api/v1/spaces/register`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ space: spaceUri })
}).then((r) => r.json())

// 2. Subscribe this browser, using the relay's VAPID public key.
const { vapidPublicKey } = await fetch(`${RELAY_URL}/health`).then((r) => r.json())
const sw = await navigator.serviceWorker.ready
const pushSub = await sw.pushManager.subscribe({
  userVisibleOnly: true,
  applicationServerKey: vapidPublicKey
})

await fetch(`${RELAY_URL}/api/v1/spaces/subscriptions`, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    authorization: `Bearer ${reg.manageToken}`
  },
  body: JSON.stringify({
    space: spaceUri,
    // Only the endpoint is needed. Pushes carry no payload, so keep the
    // subscription's `p256dh` and `auth` keys on the device.
    target: { transport: 'webpush', endpoint: pushSub.endpoint }
  })
})

// 3. Hand `reg.notify` to @atproto/lex-space. The Space host PDS then calls
//    `confirmRegistration` on the relay and starts sending updates.
const space = SpaceClient.openSpace(mySpaceSchema, SpaceRef.parse(spaceUri), {
  agent: myAuthenticatedAgent,
  notifyRegistrationProvider: async () => reg.notify
})
await space.listWriters()
```

### Service worker

By default a Web Push wake-up arrives with no data. The service worker shows a notification (browsers require one for `userVisibleOnly` subscriptions) and the app syncs from the PDS. To show real text, see [Optional end-to-end encrypted previews](#optional-end-to-end-encrypted-previews).

```js
self.addEventListener('push', (event) => {
  // event.data is null: without a writer-published preview the relay sends no payload.
  event.waitUntil(
    self.registration.showNotification('New activity', { body: 'Open the app to sync.' })
  )
})
```

### Keeping the registration alive

A notification registration lasts only as long as the Space credential it was made with (600 seconds by default on `@atproto/pds`). There are two ways to renew it.

1. **Just-in-time renewal, no daemon.** If a service or agent with read access writes to the Space, give it `reg.notify` (never `manageToken`). Before it writes, and when more than about 7 minutes have passed since the last renewal, it opens a fresh `SpaceClient` with `notifyRegistrationProvider` and calls `listWriters()`.

2. **Scheduled renewal callback.** Register a renewer endpoint that you run:

   ```bash
   curl -X POST "$RELAY_URL/api/v1/spaces/renewal" \
     -H "authorization: Bearer $MANAGE_TOKEN" \
     -H "content-type: application/json" \
     -d '{"space":"at:space/did:plc:.../com.example.chat/general","callbackUrl":"https://renewer.example.com/renew","bearerToken":"<secret your renewer checks>","intervalSeconds":480}'
   ```

   The Space's Durable Object sets an `alarm()` and, every `intervalSeconds`, sends `POST callbackUrl` with `Authorization: Bearer <bearerToken>` and the body `{ "space": "...", "notify": { "endpoint": "...", "token": "..." } }`. It sends the same request at once when the PDS reports `registrationExpired`. Your renewer needs Space read access and does the same `listWriters()` call as above. The relay never holds PDS credentials.

### Optional end-to-end encrypted previews

A zero-payload wake-up forces the service worker to authenticate against the PDS and fetch records before it can say anything useful. On mobile that often does not fit in the time the OS gives a push handler. Writers can instead hand the relay a short preview that the app has **already encrypted end to end** (for example with the Space's content key). The relay treats it as an opaque string and forwards it inside the Web Push payload, so the device can show real text offline.

1. **Subscribe with keys.** Register the Web Push target with `keys: { p256dh, auth }` from `PushSubscription.toJSON()`. The relay uses them only to encrypt the payload (RFC 8291, `aes128gcm`). Targets without keys keep getting empty wake-ups.
2. **Publish after the write succeeds.** The writer, holding `reg.notify` (never `manageToken`), calls:

   ```bash
   curl -X POST "$RELAY_URL/api/v1/spaces/preview" \
     -H "authorization: Bearer $NOTIFY_TOKEN" \
     -H "content-type: application/json" \
     -d '{"space":"at:space/did:plc:.../com.example.chat/general","preview":"<opaque E2EE string, max 2048 chars>"}'
   ```

3. **Set `PREVIEW_GRACE_MS`** (for example `2000`) on the relay.

The PDS update does not say which record was written, so the relay pairs the two by timing. If the preview arrives first, it is pushed at once and leaves a 30-second credit, so the `repoWrite` for that same write does not push again. If the `repoWrite` arrives first, it waits up to `PREVIEW_GRACE_MS` and sends a single push carrying the preview; without one it falls back to an empty wake-up. Because writers publish only after their write succeeded, the text always belongs to a record that exists. Previews are capped at 60 per minute per Space.

The service worker receives `{ "v": 1, "kind": "repo_write", "space": "...", "preview": "..." }` and decrypts `preview` with keys it already holds:

```js
self.addEventListener('push', (event) => {
  const payload = event.data ? event.data.json() : null
  event.waitUntil(
    (async () => {
      const preview = payload?.preview ? await decryptWithAppKeys(payload.space, payload.preview) : null
      await self.registration.showNotification(preview?.title ?? 'New activity', {
        body: preview?.body ?? 'Open the app to sync.'
      })
    })()
  )
})
```

## API reference

Every request except `GET /health` is a JSON body that includes `space`, the Space URI (`at:space/<authorityDid>/<spaceType>/<skey>`). The Worker uses it to pick the Durable Object. Errors come back as `{ "error": "<CODE>", "message": "..." }`.

| Method | Path | Auth | Purpose |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | None | Health check. Returns `vapidPublicKey`, or `null` when no VAPID key is configured |
| `POST` | `/api/v1/spaces/register` | None | Registers `space`. Returns `{ space, notify: { endpoint, token }, manageToken }`. Answers `409` if the Space is already registered, unless `replace: true`, which discards the old registration and issues new tokens |
| `POST` | `/api/v1/spaces/subscriptions` | `Bearer <manageToken>` | Adds or updates `target`. Returns `{ subscriptionId, count }` |
| `DELETE` | `/api/v1/spaces/subscriptions` | `Bearer <manageToken>` | Removes the target named by `subscriptionId` |
| `POST` | `/api/v1/spaces/renewal` | `Bearer <manageToken>` | Sets the renewal callback: `callbackUrl`, optional `bearerToken`, `intervalSeconds` from 60 to 3300 (default 480) |
| `POST` | `/api/v1/spaces/test-push` | `Bearer <manageToken>` | Sends a wake-up to every target and returns the outcome for each |
| `POST` | `/api/v1/spaces/preview` | `Bearer <notifyToken>` | Publishes an opaque, app-encrypted `preview` (max 2048 chars) for a write that just succeeded. Returns `{ mode: "attached" \| "pushed", delivered }`. `429` above 60 per minute per Space |
| `POST` | `/xrpc/com.atproto.space.confirmRegistration` | `token` in the body | Called by the PDS. Echoes `challenge` |
| `POST` | `/xrpc/com.atproto.space.notifySpaceUpdate` | `token` in the body | Called by the PDS with `repoWrite`, `repoRemoved`, `registrationExpired`, or `spaceDeleted` |

### Push targets

| `transport` | Target fields | What the destination receives |
| :--- | :--- | :--- |
| `webpush` | `endpoint`, optional `keys: { p256dh, auth }` | An empty request signed with VAPID. With `keys` and a writer-published preview, an RFC 8291 encrypted payload `{ v, kind, space, preview }`. No Space data reaches the push service |
| `unifiedpush` | `endpoint` | Unencrypted JSON: `{ kind, space, spaceRev }`, plus `preview` when a writer published one |
| `webhook` | `url`, optional `secret` | JSON: `{ kind, space, repo, spaceRev, receivedAt }`, plus `preview` when a writer published one. With a `secret`, an `x-relay-signature: sha256=<hex>` header |

`kind` is `repo_write`, `repo_removed`, `registration_expired`, or `space_deleted`. UnifiedPush and webhook targets do see the Space URI and revision, so point them only at servers you trust with that metadata.

Adding a target with the same transport and address as an existing one replaces it, so a device that subscribes again does not get duplicate wake-ups. Targets that answer `410` (or `404` for Web Push and UnifiedPush) are removed. An update whose `spaceRev` is not newer than the last one delivered is dropped.

### Verifying a webhook signature

The signature is HMAC-SHA256 over the raw request body, keyed with the target's `secret`.

```ts
async function verifyRelaySignature(secret: string, rawBody: string, header: string) {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify']
  )
  const hex = header.replace(/^sha256=/, '')
  const signature = Uint8Array.from(hex.match(/.{2}/g) ?? [], (byte) => Number.parseInt(byte, 16))
  return crypto.subtle.verify('HMAC', key, signature, encoder.encode(rawBody))
}
```

## Running on other runtimes

The core is one function over the standard `Request` and `Response`. The packages are not on npm yet, so use them from this workspace.

```ts
import {
  handleRelayRequest,
  InMemorySpaceRegistrationRepository,
  MultiTransportPushDispatcher
} from 'atproto-space-push-relay'

const repository = new InMemorySpaceRegistrationRepository()
const dispatcher = new MultiTransportPushDispatcher({
  vapid: { subject, publicKeyBase64Url, privateKeyJwk }
})

Bun.serve({
  port: 8787,
  fetch: (request) =>
    handleRelayRequest(request, {
      publicBaseUrl: 'https://push.example.com',
      repository,
      dispatcher,
      vapidPublicKey: publicKeyBase64Url // served on GET /health
    })
})
```

For real use, implement `SpaceRegistrationRepository` over your own storage, and pass a `SpaceRenewalPort` (such as `HttpSpaceRenewalAdapter`) with your own scheduler if you want renewal callbacks. On Cloudflare the Durable Object does both.

## Security

[trust-model.md](trust-model.md) lists what the relay sees, what it never sees, and what a compromised relay can do. In short: it handles Space URIs, writer DIDs, revisions, timing, and push endpoints. It never handles records, encryption keys, or PDS credentials, and it cannot read or forge Space data.

### Running a public instance

The relay is built to be cheap to self-host, and the defaults favor that over abuse resistance. Know these limits before you publish a deployment's URL:

* **Registration is open by default.** Unless `ALLOWED_AUTHORITY_DIDS` is set, anyone can register any Space URI, and `replace: true` lets anyone who knows a Space URI reset its registration. That stops notifications for the Space until the app registers again. It does not expose Space data. For personal or single-tenant deployments, set `ALLOWED_AUTHORITY_DIDS` to your DID(s).
* **No per-IP rate limits.** Subscriptions are capped at **20 per Space** (`MAX_SUBSCRIPTIONS_PER_SPACE`), and invalid Space URIs are rejected before touching Durable Object storage, but there is no global cap on distinct Spaces or `test-push` calls. Put Cloudflare rate limiting or an auth layer in front of `/api/v1/spaces/register` for public multi-tenant deployments.
* **Target URL checks.** By default, all push endpoints and renewal callbacks must use `https:` and cannot target loopback, link-local, or private IP/hostname literals (local dev servers opt into `allowInsecureTargets: true`). Redirects are never followed. The check does not resolve DNS, so a public hostname that points at a private address still passes. Outside Cloudflare, do not run the relay where it can reach internal services.
* **Tokens are stored as issued.** Whoever can read the relay's storage can manage its registrations.

To report a vulnerability, use GitHub's private vulnerability reporting on this repository instead of a public issue.

## Repository layout

* [packages/core](packages/core): the runtime-agnostic relay (domain, application services, HTTP router, dispatcher).
* [packages/cloudflare](packages/cloudflare): the Cloudflare Worker and Durable Object adapter, plus the Bun dev server.
* [examples/local-demo.ts](examples/local-demo.ts): the end-to-end demo behind `bun run demo`.
* [scripts/generate-vapid.ts](scripts/generate-vapid.ts): the VAPID key generator behind `bun run generate-vapid`.

## License

MIT. See [LICENSE](LICENSE).
