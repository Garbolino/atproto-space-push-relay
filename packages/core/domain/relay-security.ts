export class RelayError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly statusCode: number = 400
  ) {
    super(message)
    this.name = 'RelayError'
  }
}

const SPACE_URI_PATTERN =
  /^at:space\/(did:[a-z]+:[a-zA-Z0-9._:%-]+)\/[a-zA-Z0-9.-]+\/[a-zA-Z0-9._:~-]+$/

export function isValidSpaceUri(space: string): boolean {
  return SPACE_URI_PATTERN.test(space.trim())
}

export function extractSpaceAuthorityDid(space: string): string | null {
  const match = SPACE_URI_PATTERN.exec(space.trim())
  return match?.[1] ?? null
}

function isPrivateOrLocalHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '')
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host === 'metadata.google.internal'
  ) {
    return true
  }

  // IPv6 loopback, unspecified, IPv4-mapped, ULA (fc00::/7), and link-local (fe80::/10)
  if (host.includes(':')) {
    if (
      host === '::1' ||
      host === '::' ||
      host.startsWith('::ffff:') ||
      /^f[cd][0-9a-f]{2}:/.test(host) ||
      /^fe[89ab][0-9a-f]:/.test(host)
    ) {
      return true
    }
    return false
  }

  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (ipv4) {
    const a = Number(ipv4[1])
    const b = Number(ipv4[2])
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true
    }
  }
  return false
}

export function assertSafeTargetUrl(
  raw: string,
  label: string,
  options?: { allowInsecureTargets?: boolean }
) {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new RelayError(`Invalid ${label}`, 'INVALID_TARGET_URL', 400)
  }

  const allowInsecure = options?.allowInsecureTargets === true
  if (allowInsecure) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new RelayError(`${label} must use http or https`, 'INVALID_TARGET_URL', 400)
    }
    return
  }

  if (parsed.protocol !== 'https:') {
    throw new RelayError(`${label} must use https`, 'INVALID_TARGET_URL', 400)
  }
  if (isPrivateOrLocalHostname(parsed.hostname)) {
    throw new RelayError(
      `${label} cannot target private or loopback addresses`,
      'FORBIDDEN_TARGET_HOST',
      400
    )
  }
}

export function timingSafeEqualStrings(a: string, b: string) {
  const aBytes = new TextEncoder().encode(a)
  const bBytes = new TextEncoder().encode(b)
  const len = Math.max(aBytes.byteLength, bBytes.byteLength)
  let diff = aBytes.byteLength ^ bBytes.byteLength
  for (let i = 0; i < len; i++) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0)
  }
  return diff === 0
}

export function randomBase64UrlToken(byteLength: number = 24) {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const byte of bytes) {
    binary += String.fromCharCode(byte)
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
