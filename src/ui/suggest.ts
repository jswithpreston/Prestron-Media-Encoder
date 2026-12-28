/** "Did you mean" helper for unknown slash commands. */

function distance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0] ?? 0;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j] ?? 0;
      dp[j] = Math.min(
        (dp[j] ?? 0) + 1,
        (dp[j - 1] ?? 0) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[b.length] ?? 0;
}

/** Closest known command (prefix match first, then edit distance <= 2), or null. */
export function suggestCommand(input: string, known: readonly string[]): string | null {
  const q = input.toLowerCase();
  if (q === "") return null;
  const prefix = known.find((k) => k.startsWith(q));
  if (prefix) return prefix;
  let best: string | null = null;
  let bestD = 3;
  for (const k of known) {
    const d = distance(q, k);
    if (d < bestD) {
      bestD = d;
      best = k;
    }
  }
  return best;
}
