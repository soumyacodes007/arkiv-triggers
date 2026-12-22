import { ExpirationTime } from "@arkiv-network/sdk"
import type { ActionRunner } from "./types"

/**
 * Extends the target entity. Works only if created with permissionless extension.
 * Defaults to `additive` mode (adds days onto target's current `$expiresAt` instead of resetting from `now`).
 */
export const runExtend: ActionRunner = async (ctx) => {
  const { rule } = ctx
  if (rule.trigger.on !== "expire") return { ok: false, result: { error: "extend needs an entity target" } }
  const days = rule.extendDays ?? 0
  if (!(days > 0)) return { ok: false, result: { error: "the rule has no extendDays" } }
  if (ctx.maxExtendDays !== undefined && days > ctx.maxExtendDays) {
    return { ok: false, result: { error: `extendDays (${days}) exceeds worker cap (${ctx.maxExtendDays})`, attempts: 0 } }
  }

  const mode = rule.extendMode ?? "additive"
  let expiration: unknown
  if (mode === "additive" && ctx.targetExpiresAt !== undefined && ctx.targetExpiresAt > ctx.firedAt) {
    const blockMs = ctx.blockTimeMs ?? 2_000
    const addBlocks = BigInt(Math.round((days * 86_400_000) / blockMs))
    expiration = ExpirationTime.atBlock(ctx.targetExpiresAt + addBlocks)
  } else {
    expiration = ExpirationTime.fromDays(days)
  }

  const started = Date.now()
  try {
    const res = await ctx.wallet.extendEntity({ entityKey: rule.trigger.target, expiration })
    return { ok: true, result: { latencyMs: Date.now() - started, attempts: 1, newExpiresAt: String(res.expiresAt ?? "") } }
  } catch (e) {
    const msg = (e as Error).message
    const hint = /permission|owner/i.test(msg) ? " (the target must be created with permissionlessExtension)" : ""
    return { ok: false, result: { error: msg.slice(0, 200) + hint, latencyMs: Date.now() - started, attempts: 1 } }
  }
}
