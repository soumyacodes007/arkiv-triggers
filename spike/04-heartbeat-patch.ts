// How do we renew a heartbeat in place? (friction #7)
//   npx tsx spike/04-heartbeat-patch.ts
import { ExpirationTime } from "@arkiv-network/sdk"
import { HeartbeatSchema, heartbeatAttributes, heartbeatToCreate } from "../src/schema"
import { publicClient, walletFor } from "./lib"

const wallet = walletFor("WORKER_A_PRIVATE_KEY")
const input = { version: "spike", mode: "any" as const, lastBlock: 1n, actions: ["receipt" as const], sealKey: "0x00" as const }
const created = heartbeatToCreate(input)
const { entityKey } = await wallet.createEntity(created.schema, created.values, { expiration: created.expiration })
console.log("created", entityKey)

async function attempt(label: string, run: () => Promise<{ txHash: string }>) {
  try {
    console.log(`${label}: ok ${(await run()).txHash}`)
  } catch (e) {
    console.log(`${label}: FAILED ${(e as Error).message.slice(0, 200)}`)
  }
}

await attempt("PATCH with `set`, changed attribute only", () =>
  wallet.patchEntity(HeartbeatSchema, entityKey, { set: { lastblock: heartbeatAttributes({ ...input, lastBlock: 3n }).lastblock } }),
)
await attempt("PATCH with `set`, full attribute set", () =>
  wallet.patchEntity(HeartbeatSchema, entityKey, { set: heartbeatAttributes({ ...input, lastBlock: 4n }) }),
)
await attempt("BATCH patch + extend of the same entity", () =>
  wallet.executeBatch({
    patches: [{ schema: HeartbeatSchema, entityKey, set: heartbeatAttributes({ ...input, lastBlock: 5n }) }],
    extensions: [{ entityKey, expiration: ExpirationTime.fromSeconds(300) }],
  }),
)
const after = await publicClient.getEntity(entityKey)
console.log("lastblock now", (after.$attributes as any).lastblock, "expiresAt", after.$expiresAt)
await wallet.deleteEntity({ entityKey })
