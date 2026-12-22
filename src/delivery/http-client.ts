// DNS-rebinding-safe SSRF HTTP client (Node-only).
// Resolves DNS ONCE inside socket establishment, validates EVERY returned IPv4/IPv6 address against
// a full private/special CIDR blocklist, pins the validated IP directly to the TCP/TLS connection,
// refuses redirects, caps response body reads at 20 KB, and guarantees socket cleanup.

import { lookup as nodeDnsLookup } from "node:dns"
import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { isIP } from "node:net"

export const RESPONSE_MAX_BYTES = 20_480

export type DnsRecord = { address: string; family: 4 | 6 }
export type DnsLookupFn = (hostname: string) => Promise<DnsRecord[]>

function defaultDnsLookup(hostname: string): Promise<DnsRecord[]> {
  return new Promise((resolve, reject) => {
    nodeDnsLookup(hostname, { all: true, verbatim: true }, (err, addresses) => {
      if (err) reject(err)
      else resolve(addresses.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 })))
    })
  })
}

function parseIpv4(ip: string): number | undefined {
  const parts = ip.split(".")
  if (parts.length !== 4) return undefined
  let out = 0
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined
    const n = Number(p)
    if (n < 0 || n > 255) return undefined
    out = (out << 8) | n
  }
  return out >>> 0
}

function inCidr4(ipNum: number, base: string, prefix: number): boolean {
  const b = parseIpv4(base)!
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0
  return (ipNum & mask) === (b & mask)
}

const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8],       // "this" network
  ["10.0.0.0", 8],      // RFC 1918
  ["100.64.0.0", 10],   // CGNAT (RFC 6598)
  ["127.0.0.0", 8],     // loopback
  ["169.254.0.0", 16],  // link-local / cloud metadata
  ["172.16.0.0", 12],   // RFC 1918
  ["192.0.0.0", 24],    // IETF protocol assignments
  ["192.0.2.0", 24],    // TEST-NET-1
  ["192.168.0.0", 16],  // RFC 1918
  ["198.18.0.0", 15],   // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24],  // TEST-NET-3
  ["224.0.0.0", 4],     // multicast
  ["240.0.0.0", 4],     // reserved / broadcast
]

function parseIpv6(raw: string): bigint | undefined {
  let ip = raw.toLowerCase()
  const zoneIdx = ip.indexOf("%")
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx)

  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:127.0.0.1) into two hex hextets.
  const lastColon = ip.lastIndexOf(":")
  if (lastColon !== -1 && ip.includes(".")) {
    const v4 = parseIpv4(ip.slice(lastColon + 1))
    if (v4 === undefined) return undefined
    const hi = ((v4 >>> 16) & 0xffff).toString(16)
    const lo = (v4 & 0xffff).toString(16)
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const sides = ip.split("::")
  if (sides.length > 2) return undefined
  const left = sides[0] ? sides[0].split(":").filter(Boolean) : []
  const right = sides.length === 2 && sides[1] ? sides[1].split(":").filter(Boolean) : []
  const missing = 8 - (left.length + right.length)
  if (sides.length === 1 && missing !== 0) return undefined
  if (sides.length === 2 && missing < 0) return undefined

  const groups = [...left, ...Array(Math.max(0, missing)).fill("0"), ...right]
  if (groups.length !== 8) return undefined
  let out = 0n
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined
    out = (out << 16n) | BigInt(parseInt(g, 16))
  }
  return out
}

function inCidr6(ipVal: bigint, base: string, prefix: number): boolean {
  const b = parseIpv6(base)!
  const shift = BigInt(128 - prefix)
  return (ipVal >> shift) === (b >> shift)
}

const BLOCKED_V6: [string, number][] = [
  ["::", 128],          // unspecified
  ["::1", 128],         // loopback
  ["100::", 64],        // discard-only (RFC 6666)
  ["2001::", 32],       // Teredo
  ["2001:2::", 48],     // benchmarking
  ["2001:db8::", 32],   // documentation
  ["2002::", 16],       // 6to4
  ["64:ff9b::", 96],    // NAT64 well-known
  ["64:ff9b:1::", 48],  // NAT64 local-use
  ["fc00::", 7],        // unique local (ULA)
  ["fe80::", 10],       // link-local
  ["ff00::", 8],        // multicast
]

/** True if `ip` belongs to any private, loopback, link-local, CGNAT, tunnel, doc, or multicast range. */
export function isPrivateIp(ip: string): boolean {
  const fam = isIP(ip)
  if (fam === 4) {
    const n = parseIpv4(ip)
    if (n === undefined) return true
    return BLOCKED_V4.some(([base, prefix]) => inCidr4(n, base, prefix))
  }
  if (fam === 6) {
    const v = parseIpv6(ip)
    if (v === undefined) return true
    // IPv4-mapped IPv6 (::ffff:0:0/96) in both dotted and hex form.
    if (inCidr6(v, "::ffff:0:0", 96)) {
      const v4 = Number(v & 0xffffffffn) >>> 0
      return BLOCKED_V4.some(([base, prefix]) => inCidr4(v4, base, prefix))
    }
    return BLOCKED_V6.some(([base, prefix]) => inCidr6(v, base, prefix))
  }
  return true
}

/** Validates that a URL resolves strictly to public IP addresses. */
export async function assertPublicUrl(url: string, dnsLookup: DnsLookupFn = defaultDnsLookup): Promise<DnsRecord[]> {
  const u = new URL(url)
  const host = u.hostname.replace(/^\[|\]$/g, "")
  const fam = isIP(host)
  const records: DnsRecord[] = fam ? [{ address: host, family: fam === 6 ? 6 : 4 }] : await dnsLookup(host)
  if (!records.length || records.some((r) => isPrivateIp(r.address))) {
    throw new Error(`refusing to call ${u.hostname}: it resolves to a private address`)
  }
  return records
}

export type SafeHttpResponse = {
  status: number
  ok: boolean
  headers: Record<string, string | string[] | undefined>
  bodyExcerpt: string
}

/**
 * Performs an SSRF-hardened HTTP(S) POST request:
 * - Single DNS resolution pinned directly into the TCP/TLS socket (eliminates TOCTOU DNS rebinding)
 * - No redirects followed (`manual`)
 * - Strictly caps body reads to `maxResponseBytes` (default 20 KB) and destroys the stream immediately
 */
export async function safeHttpPost(
  url: string,
  opts: {
    headers: Record<string, string>
    body: string
    timeoutMs: number
    allowLocal?: boolean
    maxResponseBytes?: number
    dnsLookup?: DnsLookupFn
  },
): Promise<SafeHttpResponse> {
  const u = new URL(url)
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error(`unsupported protocol: ${u.protocol}`)
  }
  const hostname = u.hostname.replace(/^\[|\]$/g, "")
  const maxBytes = opts.maxResponseBytes ?? RESPONSE_MAX_BYTES

  // Resolve ONCE before opening the socket; pin exact validated IP.
  const dnsLookup = opts.dnsLookup ?? defaultDnsLookup
  const literalFam = isIP(hostname)
  const records: DnsRecord[] = literalFam ? [{ address: hostname, family: literalFam === 6 ? 6 : 4 }] : await dnsLookup(hostname)
  if (!records.length) throw new Error(`DNS lookup returned no addresses for ${u.hostname}`)
  if (!opts.allowLocal && records.some((r) => isPrivateIp(r.address))) {
    throw new Error(`refusing to call ${u.hostname}: it resolves to a private address`)
  }
  const pinned = records[0]

  const isHttps = u.protocol === "https:"
  const port = u.port ? Number(u.port) : isHttps ? 443 : 80
  const path = `${u.pathname}${u.search}`
  const payload = Buffer.from(opts.body, "utf8")
  const headers: Record<string, string | number> = {
    ...opts.headers,
    host: u.host,
    "content-length": payload.byteLength,
  }

  return new Promise<SafeHttpResponse>((resolve, reject) => {
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }

    const reqFn = isHttps ? httpsRequest : httpRequest
    const req = reqFn(
      {
        hostname,
        port,
        path,
        method: "POST",
        headers,
        timeout: opts.timeoutMs,
        ...(isHttps ? { servername: hostname } : {}),
        // Custom lookup returns the already-vetted, pinned IP without re-resolving DNS.
        // Node 20+/22+/24+ passes `{ all: true }` (expects array of { address, family }).
        lookup: (_h: string, optsArg: { all?: boolean } | undefined, cb: (err: Error | null, address: any, family?: number) => void) => {
          if (optsArg && optsArg.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }])
          } else {
            cb(null, pinned.address, pinned.family)
          }
        },
      } as any,
      (res) => {
        const status = res.statusCode ?? 0
        const chunks: Buffer[] = []
        let received = 0
        let truncated = false

        const finish = () => {
          done(() =>
            resolve({
              status,
              ok: status >= 200 && status < 300,
              headers: res.headers,
              bodyExcerpt: Buffer.concat(chunks).toString("utf8"),
            }),
          )
        }

        res.on("data", (chunk: Buffer) => {
          if (truncated) return
          const remain = maxBytes - received
          if (remain <= 0) {
            truncated = true
            res.destroy()
            finish()
            return
          }
          const slice = chunk.byteLength > remain ? chunk.subarray(0, remain) : chunk
          chunks.push(slice)
          received += slice.byteLength
          if (received >= maxBytes) {
            truncated = true
            res.destroy()
            finish()
          }
        })
        res.on("end", finish)
        res.on("close", finish)
        res.on("error", () => finish())
      },
    )

    req.on("timeout", () => {
      req.destroy(new Error(`webhook request timed out after ${opts.timeoutMs} ms`))
    })
    req.on("error", (err) => {
      done(() => reject(err))
    })
    req.end(payload)
  })
}
