// Can a query select only entities created since a block? ($createdAt in a range, as $expiresAt is.)
//   npx tsx spike/06-created-since.ts
import { existsSync } from "node:fs"
import { createPublicClient, str, u64 } from "@arkiv-network/sdk"
import { rabdi } from "@arkiv-network/sdk/chains"
import { and, eq, gte } from "@arkiv-network/sdk/query"
import { http } from "viem"

for (const f of [".env.local", ".env"]) if (existsSync(f)) process.loadEnvFile(f)
const chain = rabdi({ accessKey: process.env.ARKIV_ACCESS_KEY ?? "" })
const c: any = createPublicClient({ chain, transport: http(process.env.ARKIV_RPC_URL) })
const head: bigint = await c.getBlockNumber()
for (const since of [head - 2000n, 0n]) {
  try {
    const page = await c.select({ $key: true }).where(and(eq("type", str("trg.rule")), gte("$createdAt", u64(since)))).limit(100).fetch()
    console.log(`$createdAt >= ${since}: ${page.entities.length} rules`)
  } catch (e: any) {
    console.log(`$createdAt >= ${since}: error ${(e.shortMessage || e.message).split("\n")[0]}`)
  }
}
