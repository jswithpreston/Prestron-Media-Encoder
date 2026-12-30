export function formatBytes(bytes: number): string {
  if (bytes >= 1_073_741_824) return `${(bytes / 1_073_741_824).toFixed(1)} GB`;
  if (bytes >= 1_048_576) return `${(bytes / 1_048_576).toFixed(1)} MB`;
  if (bytes >= 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${String(bytes)} B`;
}

export function formatSavings(srcBytes: number, outBytes: number): string {
  const saved = srcBytes - outBytes;
  const pct = srcBytes > 0 ? ((saved / srcBytes) * 100).toFixed(1) : "0.0";
  if (saved >= 0) {
    return `saved ${formatBytes(saved)} (${pct}% smaller)`;
  }
  return `grew ${formatBytes(Math.abs(saved))} (${Math.abs(Number(pct)).toFixed(1)}% larger)`;
}
