// Firecrawl credit budget — a SOFT cap that protects credits WITHOUT throwing
// away the report.
//
// The old guard (metered-run.sh) killed the whole run once usage crossed the
// cap. The report is only written at the very end, so a killed run lost its
// output AND still paid for every credit spent up to that point.
//
// This budget works inside the engine instead: once the run has used CREDIT_CAP
// credits, every later web lookup (Firecrawl search/scrape and the MUNS chat
// fallback, which can also bill Firecrawl) is simply skipped. Questions already
// answered from the filings are unaffected, the run carries on, and the report
// is still written — the skipped items just read "Not retrieved".
//
// Usage is measured from the Firecrawl team balance (start balance − current
// balance), so it also counts anything the MUNS backend spends on the same
// account. If the balance API is unreachable, a local per-call estimate is used.

const FIRECRAWL_BASE = "https://api.firecrawl.dev/v1";
const BALANCE_TTL_MS = 10_000; // re-read the balance at most every 10s

const apiKey = (): string => process.env.FIRECRAWL_API_KEY?.trim() ?? "";

/** The cap in credits, or 0 when no cap is configured. */
export function creditCap(): number {
  const n = Number(process.env.CREDIT_CAP);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

let startBalance: number | null = null;
let lastBalance: number | null = null;
let lastReadAt = 0;
let estimatedUse = 0; // fallback counter when the balance API is unavailable
let exhausted = false;
let skipped = 0;
let inflight: Promise<number | null> | null = null;

async function readBalance(): Promise<number | null> {
  const key = apiKey();
  if (!key) return null;
  try {
    const res = await fetch(`${FIRECRAWL_BASE}/team/credit-usage`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) return null;
    type Balance = { remaining_credits?: number; remainingCredits?: number };
    const body = (await res.json()) as Balance & { data?: Balance };
    const d: Balance = body.data ?? body;
    const v = d.remaining_credits ?? d.remainingCredits;
    return typeof v === "number" && Number.isFinite(v) ? v : null;
  } catch {
    return null;
  }
}

// Throttled + de-duplicated balance read, so parallel questions share one call.
async function currentBalance(): Promise<number | null> {
  if (Date.now() - lastReadAt < BALANCE_TTL_MS) return lastBalance;
  if (!inflight) {
    inflight = readBalance().then((b) => {
      lastReadAt = Date.now();
      if (b !== null) lastBalance = b;
      inflight = null;
      return b;
    });
  }
  await inflight;
  return lastBalance;
}

/** Read the starting balance. Call once at the start of a run. */
export async function initCreditBudget(): Promise<void> {
  startBalance = await readBalance();
  lastBalance = startBalance;
  lastReadAt = Date.now();
}

/**
 * Credits used so far this run: the larger of the balance-based figure (from the
 * last successful balance read) and the local per-call estimate. Taking the max
 * keeps the cap working if the balance API starts failing mid-run — the cached
 * balance would otherwise freeze usage at its last reading.
 */
export async function creditsUsed(): Promise<number> {
  let fromBalance = 0;
  if (startBalance !== null) {
    const now = await currentBalance();
    if (now !== null) fromBalance = Math.max(0, startBalance - now);
  }
  return Math.max(fromBalance, estimatedUse);
}

/** Record a local estimate for one Firecrawl call (always tracked, see creditsUsed). */
export function noteEstimatedCredits(n: number): void {
  if (n > 0) estimatedUse += n;
}

/**
 * True once the run has used its credit cap. Sticky: once the cap is hit, every
 * later web lookup is skipped for the rest of the run. Always false when no
 * CREDIT_CAP is set.
 */
export async function budgetExhausted(): Promise<boolean> {
  const cap = creditCap();
  if (!cap) return false;
  if (exhausted) return true;
  if ((await creditsUsed()) >= cap) exhausted = true;
  return exhausted;
}

/** Count a question whose web research was skipped because of the cap. */
export function noteSkipped(): void {
  skipped++;
}

export async function budgetSummary(): Promise<string> {
  const cap = creditCap();
  const used = await creditsUsed();
  const how = startBalance !== null ? "from Firecrawl balance" : "local estimate — balance API unavailable";
  const capText = cap ? `cap ${cap}` : "no cap";
  const skipText = skipped ? `; ${skipped} question(s) skipped web research because the cap was reached` : "";
  return `Firecrawl credits used this run: ${used} (${how}; ${capText})${skipText}`;
}
