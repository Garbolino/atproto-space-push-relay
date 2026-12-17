import {
  handleRelayRequest,
  InMemorySpaceRegistrationRepository,
  MultiTransportPushDispatcher
} from 'atproto-space-push-relay'

const port = Number(process.env.PORT ?? 8787)
const publicBaseUrl = process.env.PUBLIC_BASE_URL ?? `http://localhost:${port}`
const previewGraceMs = Number(process.env.PREVIEW_GRACE_MS ?? 0) || 0
const allowedAuthorityDids = process.env.ALLOWED_AUTHORITY_DIDS?.split(/[\s,]+/)
  .map((d) => d.trim())
  .filter(Boolean)
const repository = new InMemorySpaceRegistrationRepository()
const dispatcher = new MultiTransportPushDispatcher()

const server = Bun.serve({
  port,
  fetch: (request) =>
    handleRelayRequest(request, {
      publicBaseUrl,
      repository,
      dispatcher,
      allowedAuthorityDids,
      previewGraceMs,
      allowInsecureTargets: true,
      runtime: 'bun'
    })
})

console.log(`[atproto-space-push-relay] listening on ${publicBaseUrl} (port ${server.port})`)
