/** 令牌桶。突发容量为每秒配额的 2 倍。 */
export class RateLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  private lastSweep = 0;
  private readonly perSecond: number;

  constructor(perSecond: number) {
    this.perSecond = perSecond;
  }

  allow(key: string, cost = 1, now = Date.now()): boolean {
    if (this.perSecond <= 0) return true;
    const cap = this.perSecond * 2;
    if (now - this.lastSweep > 60_000) {
      this.lastSweep = now;
      for (const [k, b] of this.buckets) if (now - b.at > 10_000) this.buckets.delete(k);
    }
    let b = this.buckets.get(key);
    if (!b) this.buckets.set(key, (b = { tokens: cap, at: now }));
    b.tokens = Math.min(cap, b.tokens + ((now - b.at) / 1000) * this.perSecond);
    b.at = now;
    // 单次成本大于桶容量时，只要桶是满的就放行，否则大批次永远进不来
    if (b.tokens < Math.min(cost, cap)) return false;
    b.tokens -= cost;
    return true;
  }
}
