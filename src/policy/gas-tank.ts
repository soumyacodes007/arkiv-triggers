// Prepaid Gas Tank double-entry ledger + CloudBillingPolicyEngine (browser-safe).
// Implements the Gelato 1Balance-style SaaS gas abstraction model from ARCHITECTURE.md Section 11.2:
//   - Stripe / USDC / $GLM deposits
//   - Atomic reserve before execution (`actual * (1 + marginBps/10000)`)
//   - Exact 1-wei settlement + automatic release of unused reserve
//   - Free tier strictly blocks `extend` (prevents wallet drain)

import type { Hex } from "viem"
import type { SqlExecutor } from "../coord/cloud"
import type { PolicyDecision, PolicyEngine } from "./interface"

export type TenantTier = "free" | "pro" | "team" | "enterprise"
export type DepositSource = "stripe" | "usdc" | "glm"
export type LedgerKind = "deposit" | "reserve" | "settle" | "release" | "refund"

export type TierConfig = {
  monthlyRunLimit: number
  allowExtend: boolean
  defaultReceiptMode: "onchain" | "signed"
  /** Margin in basis points (e.g. 2000 = 20%). */
  marginBps: number
}

export const TIERS: Record<TenantTier, TierConfig> = {
  free: { monthlyRunLimit: 500, allowExtend: false, defaultReceiptMode: "signed", marginBps: 2500 },
  pro: { monthlyRunLimit: 25_000, allowExtend: true, defaultReceiptMode: "signed", marginBps: 2000 },
  team: { monthlyRunLimit: 250_000, allowExtend: true, defaultReceiptMode: "onchain", marginBps: 1500 },
  enterprise: { monthlyRunLimit: Number.MAX_SAFE_INTEGER, allowExtend: true, defaultReceiptMode: "onchain", marginBps: 1500 },
}

export const GAS_TANK_SQL = `
CREATE TABLE IF NOT EXISTS gas_tank_accounts (
  tenant_id       TEXT PRIMARY KEY,
  balance_wei     NUMERIC(78, 0) NOT NULL DEFAULT 0 CHECK (balance_wei >= 0),
  reserved_wei    NUMERIC(78, 0) NOT NULL DEFAULT 0 CHECK (reserved_wei >= 0),
  low_watermark   NUMERIC(78, 0) NOT NULL DEFAULT 0,
  auto_topup_cfg  JSONB,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gas_tank_ledger (
  entry_id        TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES gas_tank_accounts(tenant_id),
  kind            TEXT NOT NULL CHECK (kind IN ('deposit', 'reserve', 'settle', 'release', 'refund')),
  amount_wei      NUMERIC(78, 0) NOT NULL,
  base_gas_wei    NUMERIC(78, 0),
  margin_bps      INTEGER,
  run_id          TEXT,
  tx_hash         TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_gas_tank_ledger_tenant ON gas_tank_ledger (tenant_id, created_at DESC);
`

export type GasTankBalance = {
  tenantId: string
  balanceWei: bigint
  reservedWei: bigint
  availableWei: bigint
  lowWatermarkWei: bigint
  isLow: boolean
}

export type GasTankLedgerEntry = {
  entryId: string
  tenantId: string
  kind: LedgerKind
  /** Positive credit or negative debit (in wei). */
  amountWei: bigint
  baseGasWei?: bigint
  marginBps?: number
  runId?: string
  txHash?: string
  createdAtMs: number
}

export type GasReservation = {
  reservationId: string
  tenantId: string
  reservedWei: bigint
  marginBps: number
  runId?: string
  settled: boolean
}

export type ReserveResult =
  | { ok: true; reservation: GasReservation }
  | { ok: false; reason: string; availableWei: bigint; requiredWei: bigint }

export type SettleResult = {
  reservationId: string
  tenantId: string
  baseGasWei: bigint
  chargedWei: bigint
  releasedWei: bigint
  refundedWei: bigint
  marginBps: number
}

export interface GasTankStore {
  getBalance(tenantId: string): Promise<GasTankBalance>
  setLowWatermark(tenantId: string, watermarkWei: bigint): Promise<void>
  deposit(tenantId: string, amountWei: bigint, meta: { source: DepositSource; ref?: string }): Promise<GasTankLedgerEntry>
  reserve(tenantId: string, estimatedBaseGasWei: bigint, opts?: { marginBps?: number; runId?: string }): Promise<ReserveResult>
  settle(reservationId: string, actualBaseGasWei: bigint, txHash?: string): Promise<SettleResult>
  release(reservationId: string, reason?: string): Promise<void>
  listLedger(tenantId: string, limit?: number): Promise<GasTankLedgerEntry[]>
}

/** Rounds `(base * (10000 + marginBps)) / 10000` UP to the nearest wei. */
export function applyMarginWei(baseGasWei: bigint, marginBps: number): bigint {
  if (baseGasWei <= 0n) return 0n
  return (baseGasWei * BigInt(10_000 + marginBps) + 9_999n) / 10_000n
}

let seq = 0
const nextId = (prefix: string) => `${prefix}-${Date.now()}-${++seq}`

export class MemoryGasTankStore implements GasTankStore {
  readonly #accounts = new Map<string, { balanceWei: bigint; reservedWei: bigint; lowWatermarkWei: bigint }>()
  readonly #reservations = new Map<string, GasReservation>()
  readonly #ledger: GasTankLedgerEntry[] = []

  #ensure(tenantId: string) {
    let acc = this.#accounts.get(tenantId)
    if (!acc) {
      acc = { balanceWei: 0n, reservedWei: 0n, lowWatermarkWei: 0n }
      this.#accounts.set(tenantId, acc)
    }
    return acc
  }

  async getBalance(tenantId: string): Promise<GasTankBalance> {
    const acc = this.#ensure(tenantId)
    const availableWei = acc.balanceWei > acc.reservedWei ? acc.balanceWei - acc.reservedWei : 0n
    return {
      tenantId,
      balanceWei: acc.balanceWei,
      reservedWei: acc.reservedWei,
      availableWei,
      lowWatermarkWei: acc.lowWatermarkWei,
      isLow: acc.lowWatermarkWei > 0n && availableWei < acc.lowWatermarkWei,
    }
  }

  async setLowWatermark(tenantId: string, watermarkWei: bigint): Promise<void> {
    this.#ensure(tenantId).lowWatermarkWei = watermarkWei
  }

  async deposit(tenantId: string, amountWei: bigint, meta: { source: DepositSource; ref?: string }): Promise<GasTankLedgerEntry> {
    if (amountWei <= 0n) throw new RangeError("deposit amountWei must be positive")
    const acc = this.#ensure(tenantId)
    acc.balanceWei += amountWei
    const entry: GasTankLedgerEntry = {
      entryId: nextId("dep"),
      tenantId,
      kind: "deposit",
      amountWei,
      txHash: meta.ref,
      createdAtMs: Date.now(),
    }
    this.#ledger.push(entry)
    return entry
  }

  async reserve(tenantId: string, estimatedBaseGasWei: bigint, opts: { marginBps?: number; runId?: string } = {}): Promise<ReserveResult> {
    const marginBps = opts.marginBps ?? 2000
    const requiredWei = applyMarginWei(estimatedBaseGasWei, marginBps)
    const acc = this.#ensure(tenantId)
    const availableWei = acc.balanceWei > acc.reservedWei ? acc.balanceWei - acc.reservedWei : 0n
    if (availableWei < requiredWei) {
      return { ok: false, reason: `insufficient Gas Tank balance (available ${availableWei} wei, need ${requiredWei} wei)`, availableWei, requiredWei }
    }
    acc.reservedWei += requiredWei
    const reservation: GasReservation = {
      reservationId: nextId("res"),
      tenantId,
      reservedWei: requiredWei,
      marginBps,
      runId: opts.runId,
      settled: false,
    }
    this.#reservations.set(reservation.reservationId, reservation)
    this.#ledger.push({
      entryId: reservation.reservationId,
      tenantId,
      kind: "reserve",
      amountWei: -requiredWei,
      baseGasWei: estimatedBaseGasWei,
      marginBps,
      runId: opts.runId,
      createdAtMs: Date.now(),
    })
    return { ok: true, reservation }
  }

  async settle(reservationId: string, actualBaseGasWei: bigint, txHash?: string): Promise<SettleResult> {
    const r = this.#reservations.get(reservationId)
    if (!r) throw new Error(`unknown reservation "${reservationId}"`)
    if (r.settled) throw new Error(`reservation "${reservationId}" already settled`)
    r.settled = true

    const acc = this.#ensure(r.tenantId)
    const idealCharge = applyMarginWei(actualBaseGasWei, r.marginBps)
    const chargedWei = idealCharge > acc.balanceWei ? acc.balanceWei : idealCharge

    acc.reservedWei = acc.reservedWei >= r.reservedWei ? acc.reservedWei - r.reservedWei : 0n
    acc.balanceWei -= chargedWei
    const refundedWei = r.reservedWei > chargedWei ? r.reservedWei - chargedWei : 0n

    const now = Date.now()
    this.#ledger.push({
      entryId: nextId("stl"),
      tenantId: r.tenantId,
      kind: "settle",
      amountWei: -chargedWei,
      baseGasWei: actualBaseGasWei,
      marginBps: r.marginBps,
      runId: r.runId,
      txHash,
      createdAtMs: now,
    })
    if (refundedWei > 0n) {
      this.#ledger.push({
        entryId: nextId("rel"),
        tenantId: r.tenantId,
        kind: "release",
        amountWei: refundedWei,
        runId: r.runId,
        createdAtMs: now,
      })
    }

    return {
      reservationId,
      tenantId: r.tenantId,
      baseGasWei: actualBaseGasWei,
      chargedWei,
      releasedWei: r.reservedWei,
      refundedWei,
      marginBps: r.marginBps,
    }
  }

  async release(reservationId: string, _reason?: string): Promise<void> {
    const r = this.#reservations.get(reservationId)
    if (!r || r.settled) return
    r.settled = true
    const acc = this.#ensure(r.tenantId)
    acc.reservedWei = acc.reservedWei >= r.reservedWei ? acc.reservedWei - r.reservedWei : 0n
    this.#ledger.push({
      entryId: nextId("rel"),
      tenantId: r.tenantId,
      kind: "release",
      amountWei: r.reservedWei,
      runId: r.runId,
      createdAtMs: Date.now(),
    })
  }

  async listLedger(tenantId: string, limit = 100): Promise<GasTankLedgerEntry[]> {
    return this.#ledger.filter((e) => e.tenantId === tenantId).slice(-limit).reverse()
  }
}

/** PostgreSQL-backed GasTankStore matching `GAS_TANK_SQL`. */
export class PostgresGasTankStore implements GasTankStore {
  constructor(private readonly sql: SqlExecutor) {}

  async ensureSchema(): Promise<void> {
    await this.sql.query(GAS_TANK_SQL)
  }

  async getBalance(tenantId: string): Promise<GasTankBalance> {
    await this.sql.query(`INSERT INTO gas_tank_accounts (tenant_id) VALUES ($1) ON CONFLICT (tenant_id) DO NOTHING`, [tenantId])
    const res = await this.sql.query<{ balance_wei: string; reserved_wei: string; low_watermark: string }>(
      `SELECT balance_wei, reserved_wei, low_watermark FROM gas_tank_accounts WHERE tenant_id = $1`,
      [tenantId],
    )
    const row = res.rows[0] ?? { balance_wei: "0", reserved_wei: "0", low_watermark: "0" }
    const balanceWei = BigInt(row.balance_wei)
    const reservedWei = BigInt(row.reserved_wei)
    const lowWatermarkWei = BigInt(row.low_watermark)
    const availableWei = balanceWei > reservedWei ? balanceWei - reservedWei : 0n
    return { tenantId, balanceWei, reservedWei, availableWei, lowWatermarkWei, isLow: lowWatermarkWei > 0n && availableWei < lowWatermarkWei }
  }

  async setLowWatermark(tenantId: string, watermarkWei: bigint): Promise<void> {
    await this.sql.query(
      `INSERT INTO gas_tank_accounts (tenant_id, low_watermark) VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE SET low_watermark = EXCLUDED.low_watermark, updated_at = now()`,
      [tenantId, watermarkWei.toString()],
    )
  }

  async deposit(tenantId: string, amountWei: bigint, meta: { source: DepositSource; ref?: string }): Promise<GasTankLedgerEntry> {
    if (amountWei <= 0n) throw new RangeError("deposit amountWei must be positive")
    await this.sql.query(
      `INSERT INTO gas_tank_accounts (tenant_id, balance_wei) VALUES ($1, $2)
       ON CONFLICT (tenant_id) DO UPDATE SET balance_wei = gas_tank_accounts.balance_wei + EXCLUDED.balance_wei, updated_at = now()`,
      [tenantId, amountWei.toString()],
    )
    const entryId = nextId("dep")
    await this.sql.query(
      `INSERT INTO gas_tank_ledger (entry_id, tenant_id, kind, amount_wei, tx_hash) VALUES ($1, $2, 'deposit', $3, $4)`,
      [entryId, tenantId, amountWei.toString(), meta.ref ?? null],
    )
    return { entryId, tenantId, kind: "deposit", amountWei, txHash: meta.ref, createdAtMs: Date.now() }
  }

  async reserve(tenantId: string, estimatedBaseGasWei: bigint, opts: { marginBps?: number; runId?: string } = {}): Promise<ReserveResult> {
    const marginBps = opts.marginBps ?? 2000
    const requiredWei = applyMarginWei(estimatedBaseGasWei, marginBps)
    const updated = await this.sql.query<{ balance_wei: string; reserved_wei: string }>(
      `UPDATE gas_tank_accounts
       SET reserved_wei = reserved_wei + $2, updated_at = now()
       WHERE tenant_id = $1 AND (balance_wei - reserved_wei) >= $2
       RETURNING balance_wei, reserved_wei`,
      [tenantId, requiredWei.toString()],
    )
    if (!updated.rows.length) {
      const bal = await this.getBalance(tenantId)
      return { ok: false, reason: `insufficient Gas Tank balance`, availableWei: bal.availableWei, requiredWei }
    }
    const reservationId = nextId("res")
    await this.sql.query(
      `INSERT INTO gas_tank_ledger (entry_id, tenant_id, kind, amount_wei, base_gas_wei, margin_bps, run_id)
       VALUES ($1, $2, 'reserve', $3, $4, $5, $6)`,
      [reservationId, tenantId, (-requiredWei).toString(), estimatedBaseGasWei.toString(), marginBps, opts.runId ?? null],
    )
    return { ok: true, reservation: { reservationId, tenantId, reservedWei: requiredWei, marginBps, runId: opts.runId, settled: false } }
  }

  async settle(reservationId: string, actualBaseGasWei: bigint, txHash?: string): Promise<SettleResult> {
    const resRow = await this.sql.query<{ tenant_id: string; amount_wei: string; margin_bps: number; run_id: string | null }>(
      `SELECT tenant_id, amount_wei, margin_bps, run_id FROM gas_tank_ledger WHERE entry_id = $1 AND kind = 'reserve'`,
      [reservationId],
    )
    if (!resRow.rows.length) throw new Error(`unknown reservation "${reservationId}"`)
    const r = resRow.rows[0]
    const reservedWei = -BigInt(r.amount_wei)
    const marginBps = Number(r.margin_bps ?? 2000)
    const chargedWei = applyMarginWei(actualBaseGasWei, marginBps)
    const refundedWei = reservedWei > chargedWei ? reservedWei - chargedWei : 0n
    await this.sql.query(
      `UPDATE gas_tank_accounts
       SET reserved_wei = GREATEST(0, reserved_wei - $2), balance_wei = GREATEST(0, balance_wei - $3), updated_at = now()
       WHERE tenant_id = $1`,
      [r.tenant_id, reservedWei.toString(), chargedWei.toString()],
    )
    await this.sql.query(
      `INSERT INTO gas_tank_ledger (entry_id, tenant_id, kind, amount_wei, base_gas_wei, margin_bps, run_id, tx_hash)
       VALUES ($1, $2, 'settle', $3, $4, $5, $6, $7)`,
      [nextId("stl"), r.tenant_id, (-chargedWei).toString(), actualBaseGasWei.toString(), marginBps, r.run_id, txHash ?? null],
    )
    if (refundedWei > 0n) {
      await this.sql.query(
        `INSERT INTO gas_tank_ledger (entry_id, tenant_id, kind, amount_wei, run_id)
         VALUES ($1, $2, 'release', $3, $4)`,
        [nextId("rel"), r.tenant_id, refundedWei.toString(), r.run_id],
      )
    }
    return { reservationId, tenantId: r.tenant_id, baseGasWei: actualBaseGasWei, chargedWei, releasedWei: reservedWei, refundedWei, marginBps }
  }

  async release(reservationId: string): Promise<void> {
    const resRow = await this.sql.query<{ tenant_id: string; amount_wei: string; run_id: string | null }>(
      `SELECT tenant_id, amount_wei, run_id FROM gas_tank_ledger WHERE entry_id = $1 AND kind = 'reserve'`,
      [reservationId],
    )
    if (!resRow.rows.length) return
    const r = resRow.rows[0]
    const reservedWei = -BigInt(r.amount_wei)
    await this.sql.query(
      `UPDATE gas_tank_accounts SET reserved_wei = GREATEST(0, reserved_wei - $2), updated_at = now() WHERE tenant_id = $1`,
      [r.tenant_id, reservedWei.toString()],
    )
    await this.sql.query(
      `INSERT INTO gas_tank_ledger (entry_id, tenant_id, kind, amount_wei, run_id) VALUES ($1, $2, 'release', $3, $4)`,
      [nextId("rel"), r.tenant_id, reservedWei.toString(), r.run_id],
    )
  }

  async listLedger(tenantId: string, limit = 100): Promise<GasTankLedgerEntry[]> {
    const res = await this.sql.query<any>(
      `SELECT * FROM gas_tank_ledger WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [tenantId, limit],
    )
    return res.rows.map((r) => ({
      entryId: r.entry_id,
      tenantId: r.tenant_id,
      kind: r.kind,
      amountWei: BigInt(r.amount_wei),
      baseGasWei: r.base_gas_wei != null ? BigInt(r.base_gas_wei) : undefined,
      marginBps: r.margin_bps != null ? Number(r.margin_bps) : undefined,
      runId: r.run_id ?? undefined,
      txHash: r.tx_hash ?? undefined,
      createdAtMs: new Date(r.created_at).getTime(),
    }))
  }
}

export class GasTankLedger {
  constructor(private readonly store: GasTankStore) {}
  getBalance = (tenantId: string) => this.store.getBalance(tenantId)
  setLowWatermark = (tenantId: string, wei: bigint) => this.store.setLowWatermark(tenantId, wei)
  deposit = (tenantId: string, amountWei: bigint, meta: { source: DepositSource; ref?: string }) => this.store.deposit(tenantId, amountWei, meta)
  reserve = (tenantId: string, estimatedBaseGasWei: bigint, opts?: { marginBps?: number; runId?: string }) => this.store.reserve(tenantId, estimatedBaseGasWei, opts)
  settle = (reservationId: string, actualBaseGasWei: bigint, txHash?: string) => this.store.settle(reservationId, actualBaseGasWei, txHash)
  release = (reservationId: string, reason?: string) => this.store.release(reservationId, reason)
  listLedger = (tenantId: string, limit?: number) => this.store.listLedger(tenantId, limit)
}

export type TenantInfo = {
  tenantId: string
  tier: TenantTier
  receiptMode?: "onchain" | "signed"
  maxExtendDays?: number
}

export type CloudBillingPolicyOptions = {
  ledger: GasTankLedger
  resolveTenant: (creator: Hex) => Promise<TenantInfo> | TenantInfo
  /** Default estimated gas per on-chain execution (wei) when caller omits `estimatedGasWei`. */
  defaultEstimatedGasWei?: bigint
  /** Optional custom monthly usage counter (defaults to in-memory per YYYY-MM). */
  getMonthlyRuns?: (tenantId: string) => Promise<number>
  incMonthlyRuns?: (tenantId: string) => Promise<void>
}

export class CloudBillingPolicyEngine implements PolicyEngine {
  readonly #monthly = new Map<string, number>()

  constructor(private readonly opts: CloudBillingPolicyOptions) {}

  #monthKey(tenantId: string): string {
    const ym = new Date().toISOString().slice(0, 7)
    return `${tenantId}:${ym}`
  }

  async canExecute(ctx: Parameters<PolicyEngine["canExecute"]>[0]): Promise<PolicyDecision> {
    const tenant = await this.opts.resolveTenant(ctx.creator)
    const tierCfg = TIERS[tenant.tier]

    // 1. Free tier strictly forbids `extend` to prevent wallet drain.
    if (ctx.rule.action === "extend" && !tierCfg.allowExtend) {
      return {
        allowed: false,
        code: "ACTION_NOT_PERMITTED",
        reason: `extend action requires a Pro/Team/Enterprise plan with a funded Prepaid Gas Tank`,
      }
    }

    // 2. Enforce monthly execution quota.
    const used = this.opts.getMonthlyRuns
      ? await this.opts.getMonthlyRuns(tenant.tenantId)
      : (this.#monthly.get(this.#monthKey(tenant.tenantId)) ?? 0)
    if (used >= tierCfg.monthlyRunLimit) {
      return {
        allowed: false,
        code: "QUOTA_EXCEEDED",
        reason: `tenant "${tenant.tenantId}" exceeded ${tenant.tier} monthly limit (${tierCfg.monthlyRunLimit})`,
      }
    }

    const receiptMode = tenant.receiptMode ?? tierCfg.defaultReceiptMode
    const needsGasReservation = ctx.rule.action === "extend" || receiptMode === "onchain"
    let reservationId: string | undefined

    if (needsGasReservation) {
      const est = ctx.estimatedGasWei ?? this.opts.defaultEstimatedGasWei ?? 100_000_000_000_000n // 0.0001 GLM default
      const res = await this.opts.ledger.reserve(tenant.tenantId, est, { marginBps: tierCfg.marginBps, runId: ctx.rule.key })
      if (!res.ok) {
        return { allowed: false, code: "INSUFFICIENT_GAS_TANK", reason: res.reason }
      }
      reservationId = res.reservation.reservationId
    }

    return {
      allowed: true,
      receiptMode,
      maxExtendDays: tenant.maxExtendDays ?? 90,
      reservationId,
    }
  }

  async onExecuted(ctx: Parameters<NonNullable<PolicyEngine["onExecuted"]>>[0]): Promise<void> {
    const tenant = await this.opts.resolveTenant(ctx.creator)
    if (this.opts.incMonthlyRuns) {
      await this.opts.incMonthlyRuns(tenant.tenantId)
    } else {
      const k = this.#monthKey(tenant.tenantId)
      this.#monthly.set(k, (this.#monthly.get(k) ?? 0) + 1)
    }

    if (ctx.decision.reservationId) {
      if (ctx.actualGasWei !== undefined && ctx.actualGasWei > 0n) {
        await this.opts.ledger.settle(ctx.decision.reservationId, ctx.actualGasWei)
      } else {
        await this.opts.ledger.release(ctx.decision.reservationId, ctx.ok ? "no-gas-used" : "execution-failed")
      }
    }
  }
}
