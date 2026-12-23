// Safe declarative expression AST & template interpolator (zero eval / new Function).
// Browser-safe (zero node:* imports) so Studio Canvas and Worker share identical validation & semantics.

export type CompareOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "contains"
  | "startsWith"
  | "matches"
  | "exists"

export type ExprPredicate = {
  path: string
  op: CompareOp
  value?: unknown
}

export type ExprNode =
  | ExprPredicate
  | { all: ExprNode[] }
  | { any: ExprNode[] }
  | { not: ExprNode }

export type ExprBounds = {
  maxDepth?: number
  maxOps?: number
  maxRegexLen?: number
}

export class ExprError extends Error {}

const DEFAULT_MAX_DEPTH = 10
const DEFAULT_MAX_OPS = 256
const DEFAULT_MAX_REGEX_LEN = 128
const DEFAULT_MAX_TEMPLATE_BYTES = 32_768

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"])
const COMPARE_OPS = new Set<CompareOp>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "contains",
  "startsWith",
  "matches",
  "exists",
])

const enc = new TextEncoder()

/** Prototype-pollution-safe dot-path resolver (supports numeric array indices). */
export function resolvePath(ctx: unknown, path: string): unknown {
  if (typeof path !== "string" || !path.trim()) return undefined
  const parts = path.split(".")
  let cur: unknown = ctx
  for (const part of parts) {
    if (!part || FORBIDDEN_KEYS.has(part)) {
      throw new ExprError(`forbidden or empty path segment "${part}" in "${path}"`)
    }
    if (cur === null || cur === undefined) return undefined
    if (typeof cur !== "object") return undefined
    if (Array.isArray(cur)) {
      if (!/^\d+$/.test(part)) return undefined
      cur = cur[Number(part)]
      continue
    }
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

/**
 * Rejects regex patterns prone to catastrophic backtracking (nested quantifiers / overly long patterns).
 */
export function assertSafeRegex(pattern: string, maxLen = DEFAULT_MAX_REGEX_LEN): RegExp {
  if (typeof pattern !== "string" || pattern.length === 0 || pattern.length > maxLen) {
    throw new ExprError(`regex pattern length must be 1..${maxLen}`)
  }
  // Reject obvious nested quantifiers like (a+)+, (a*)*, (.+)*, (a{1,})+, etc.
  if (/\([^)]*[+*][^)]*\)[+*{]/.test(pattern) || /\([^)]*\|[^)]*\)[+*{]/.test(pattern)) {
    throw new ExprError(`unsafe regex pattern rejected (possible ReDoS): "${pattern}"`)
  }
  try {
    return new RegExp(pattern)
  } catch (e) {
    throw new ExprError(`invalid regex "${pattern}": ${(e as Error).message}`)
  }
}

/** Validates an expression AST statically (depth, total node count, operators, path safety, ReDoS). */
export function validateExpr(node: ExprNode, opts: ExprBounds = {}): void {
  const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH
  const maxOps = opts.maxOps ?? DEFAULT_MAX_OPS
  const maxRegexLen = opts.maxRegexLen ?? DEFAULT_MAX_REGEX_LEN
  let count = 0

  const walk = (n: ExprNode, depth: number): void => {
    if (!n || typeof n !== "object") throw new ExprError("expression node must be an object")
    if (depth > maxDepth) throw new ExprError(`expression depth exceeds limit (${maxDepth})`)
    count++
    if (count > maxOps) throw new ExprError(`expression node count exceeds limit (${maxOps})`)

    if ("all" in n) {
      if (!Array.isArray(n.all)) throw new ExprError("all must be an array")
      for (const child of n.all) walk(child, depth + 1)
      return
    }
    if ("any" in n) {
      if (!Array.isArray(n.any)) throw new ExprError("any must be an array")
      for (const child of n.any) walk(child, depth + 1)
      return
    }
    if ("not" in n) {
      walk(n.not, depth + 1)
      return
    }

    const p = n as ExprPredicate
    if (typeof p.path !== "string" || !p.path.trim()) throw new ExprError("predicate path must be a non-empty string")
    for (const seg of p.path.split(".")) {
      if (!seg || FORBIDDEN_KEYS.has(seg)) throw new ExprError(`forbidden or empty path segment "${seg}" in "${p.path}"`)
    }
    if (!COMPARE_OPS.has(p.op)) throw new ExprError(`unsupported operator "${String(p.op)}"`)
    if (p.op === "matches") {
      if (typeof p.value !== "string") throw new ExprError("matches operator requires a string pattern")
      assertSafeRegex(p.value, maxRegexLen)
    }
    if (p.op === "in" && !Array.isArray(p.value)) {
      throw new ExprError("in operator requires an array value")
    }
  }

  walk(node, 1)
}

function toComparableNum(v: unknown): bigint | number | undefined {
  if (typeof v === "bigint") return v
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    try {
      return BigInt(v.trim())
    } catch {
      return Number(v.trim())
    }
  }
  if (typeof v === "string" && /^-?\d+\.\d+$/.test(v.trim())) return Number(v.trim())
  return undefined
}

function compareValues(lhs: unknown, rhs: unknown): number | undefined {
  const a = toComparableNum(lhs)
  const b = toComparableNum(rhs)
  if (a !== undefined && b !== undefined) {
    if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0
    const na = Number(a)
    const nb = Number(b)
    return na < nb ? -1 : na > nb ? 1 : 0
  }
  if (typeof lhs === "string" && typeof rhs === "string") {
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0
  }
  return undefined
}

function equalsValue(lhs: unknown, rhs: unknown): boolean {
  if (lhs === rhs) return true
  if (typeof lhs === "bigint" || typeof rhs === "bigint") {
    const a = toComparableNum(lhs)
    const b = toComparableNum(rhs)
    if (a !== undefined && b !== undefined) {
      if (typeof a === "bigint" && typeof b === "bigint") return a === b
      return Number(a) === Number(b)
    }
  }
  return false
}

/** Deterministically evaluates a validated expression AST against a read-only context object. */
export function evaluateExpr(node: ExprNode, ctx: unknown, opts: ExprBounds = {}): boolean {
  validateExpr(node, opts)
  const maxOps = opts.maxOps ?? DEFAULT_MAX_OPS
  let ops = 0

  const evalNode = (n: ExprNode): boolean => {
    ops++
    if (ops > maxOps) throw new ExprError(`expression evaluation exceeded ${maxOps} ops`)
    if ("all" in n) return n.all.every(evalNode)
    if ("any" in n) return n.any.some(evalNode)
    if ("not" in n) return !evalNode(n.not)

    const p = n as ExprPredicate
    const lhs = resolvePath(ctx, p.path)
    switch (p.op) {
      case "exists":
        return lhs !== undefined && lhs !== null
      case "eq":
        return equalsValue(lhs, p.value)
      case "neq":
        return !equalsValue(lhs, p.value)
      case "gt": {
        const c = compareValues(lhs, p.value)
        return c !== undefined && c > 0
      }
      case "gte": {
        const c = compareValues(lhs, p.value)
        return c !== undefined && c >= 0
      }
      case "lt": {
        const c = compareValues(lhs, p.value)
        return c !== undefined && c < 0
      }
      case "lte": {
        const c = compareValues(lhs, p.value)
        return c !== undefined && c <= 0
      }
      case "in":
        return Array.isArray(p.value) && p.value.some((item) => equalsValue(lhs, item))
      case "contains":
        if (typeof lhs === "string" && typeof p.value === "string") return lhs.includes(p.value)
        if (Array.isArray(lhs)) return lhs.some((item) => equalsValue(item, p.value))
        return false
      case "startsWith":
        return typeof lhs === "string" && typeof p.value === "string" && lhs.startsWith(p.value)
      case "matches": {
        if (typeof lhs !== "string") return false
        const re = assertSafeRegex(String(p.value), opts.maxRegexLen ?? DEFAULT_MAX_REGEX_LEN)
        return re.test(lhs)
      }
      default:
        return false
    }
  }

  return evalNode(node)
}

/**
 * Safe `{{path.to.value}}` template renderer with prototype-pollution protection and hard byte ceiling.
 * Unknown paths are left intact as `{{path}}`.
 */
export function renderTemplate(template: string, ctx: unknown, maxBytes = DEFAULT_MAX_TEMPLATE_BYTES): string {
  const rendered = template.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, path: string) => {
    const val = resolvePath(ctx, path)
    if (val === undefined || val === null) return match
    if (typeof val === "bigint") return val.toString()
    if (typeof val === "object") return JSON.stringify(val)
    return String(val)
  })
  if (enc.encode(rendered).length > maxBytes) {
    throw new ExprError(`rendered template exceeds ${maxBytes} bytes limit`)
  }
  return rendered
}
