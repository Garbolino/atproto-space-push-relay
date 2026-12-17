#!/usr/bin/env bun
/**
 * Generates a P-256 VAPID keypair using pure WebCrypto (RFC 8292)
 * ready to load into Cloudflare Workers secrets for Web Push.
 */

function toBase64Url(bytes: Uint8Array) {
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

async function main() {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify'
  ])
  const rawPublic = new Uint8Array(await crypto.subtle.exportKey('raw', keyPair.publicKey))
  const publicKeyBase64Url = toBase64Url(rawPublic)
  const privateKeyJwk = JSON.stringify(await crypto.subtle.exportKey('jwk', keyPair.privateKey))

  console.log('Generated P-256 VAPID keypair (RFC 8292):\n')
  console.log(`VAPID_PUBLIC_KEY=${publicKeyBase64Url}`)
  console.log(`VAPID_PRIVATE_KEY_JWK=${privateKeyJwk}\n`)
  console.log('Configure on Cloudflare Workers (from packages/cloudflare):')
  console.log(
    '  bunx wrangler secret put VAPID_SUBJECT   # e.g. mailto:you@example.com or https://your-worker.workers.dev'
  )
  console.log('  bunx wrangler secret put VAPID_PUBLIC_KEY')
  console.log('  bunx wrangler secret put VAPID_PRIVATE_KEY_JWK')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
