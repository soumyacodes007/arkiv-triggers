// Zero-dependency Prometheus text-format metrics registry matching Section 14.1 of ARCHITECTURE.md.

type LabelMap = Record<string, string>

function labelKey(labels: LabelMap): string {
  const keys = Object.keys(labels).sort()
  if (!keys.length) return ""
  return keys.map((k) => `${k}="${String(labels[k]).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`).join(",")
}

class CounterMetric {
  readonly #values = new Map<string, number>()
  constructor(readonly name: string, readonly help: string) {}

  inc(labels: LabelMap = {}, delta = 1): void {
    const k = labelKey(labels)
    this.#values.set(k, (this.#values.get(k) ?? 0) + delta)
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`]
    for (const [k, v] of this.#values) {
      out.push(k ? `${this.name}{${k}} ${v}` : `${this.name} ${v}`)
    }
    return out
  }
}

class GaugeMetric {
  readonly #values = new Map<string, number>()
  constructor(readonly name: string, readonly help: string) {}

  set(value: number, labels: LabelMap = {}): void {
    const k = labelKey(labels)
    this.#values.set(k, value)
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`]
    for (const [k, v] of this.#values) {
      out.push(k ? `${this.name}{${k}} ${v}` : `${this.name} ${v}`)
    }
    return out
  }
}

type HistState = { buckets: number[]; count: number; sum: number }

class HistogramMetric {
  readonly #states = new Map<string, HistState>()
  constructor(readonly name: string, readonly help: string, readonly bounds: readonly number[]) {}

  observe(value: number, labels: LabelMap = {}): void {
    const k = labelKey(labels)
    let st = this.#states.get(k)
    if (!st) {
      st = { buckets: this.bounds.map(() => 0), count: 0, sum: 0 }
      this.#states.set(k, st)
    }
    st.count++
    st.sum += value
    for (let i = 0; i < this.bounds.length; i++) {
      if (value <= this.bounds[i]) st.buckets[i]++
    }
  }

  render(): string[] {
    const out = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`]
    for (const [k, st] of this.#states) {
      const prefix = k ? `${k},` : ""
      for (let i = 0; i < this.bounds.length; i++) {
        out.push(`${this.name}_bucket{${prefix}le="${this.bounds[i]}"} ${st.buckets[i]}`)
      }
      out.push(`${this.name}_bucket{${prefix}le="+Inf"} ${st.count}`)
      out.push(k ? `${this.name}_sum{${k}} ${st.sum}` : `${this.name}_sum ${st.sum}`)
      out.push(k ? `${this.name}_count{${k}} ${st.count}` : `${this.name}_count ${st.count}`)
    }
    return out
  }
}

export class MetricsRegistry {
  readonly headBlock = new GaugeMetric("opentrigger_head_block", "Latest observed Arkiv head block.")
  readonly blocksBehind = new GaugeMetric("opentrigger_blocks_behind", "Blocks behind confirmed head.")
  readonly triggerLatencyBlocks = new HistogramMetric(
    "opentrigger_trigger_latency_blocks",
    "Latency between rule deadline and fired block.",
    [0, 1, 2, 3, 5, 10, 30],
  )
  readonly rpcRequestsTotal = new CounterMetric("opentrigger_rpc_requests_total", "Total Arkiv RPC requests made.")
  readonly arkivQuotaRemaining = new GaugeMetric("opentrigger_arkiv_quota_remaining", "Last reported Arkiv quota remaining header.")
  readonly walletBalanceGlm = new GaugeMetric("opentrigger_wallet_balance_glm", "Worker wallet balance in GLM.")
  readonly writerBatchSize = new HistogramMetric("opentrigger_writer_batch_size", "Writes packed into each executeBatch tx.", [1, 2, 5, 10, 20, 40, 60])
  readonly writerPendingQueue = new GaugeMetric("opentrigger_writer_pending_queue", "Queued write operations per lane.")
  readonly runsTotal = new CounterMetric("opentrigger_runs_total", "Total rule executions by status and action.")
  readonly policyDeniedTotal = new CounterMetric("opentrigger_policy_denied_total", "Executions denied by PolicyEngine.")
  readonly webhookDeliveryDurationSec = new HistogramMetric(
    "opentrigger_webhook_delivery_duration_seconds",
    "Outbound webhook delivery duration in seconds.",
    [0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  )
  readonly circuitBreakerOpen = new GaugeMetric("opentrigger_circuit_breaker_open", "1 when a destination circuit breaker is open.")
  readonly recoveryPendingChunks = new GaugeMetric("opentrigger_recovery_pending_chunks", "Pending missed-block recovery chunks.")

  renderPrometheus(): string {
    const sections = [
      this.headBlock,
      this.blocksBehind,
      this.triggerLatencyBlocks,
      this.rpcRequestsTotal,
      this.arkivQuotaRemaining,
      this.walletBalanceGlm,
      this.writerBatchSize,
      this.writerPendingQueue,
      this.runsTotal,
      this.policyDeniedTotal,
      this.webhookDeliveryDurationSec,
      this.circuitBreakerOpen,
      this.recoveryPendingChunks,
    ].flatMap((m) => m.render())
    return sections.join("\n") + "\n"
  }
}
