import { randomBytes, timingSafeEqual } from "node:crypto";

export function opaqueId() {
  return randomBytes(32).toString("base64url");
}

export function matches(a: unknown, b: string) {
  if (typeof a !== "string") return false;
  const provided = Buffer.from(a);
  const expected = Buffer.from(b);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export class ExpiringStore<T> {
  private entries = new Map<string, { value: T; until: number }>();

  private readonly onDelete?: (value: T) => void;

  constructor(onDelete?: (value: T) => void) {
    this.onDelete = onDelete;
  }

  set(key: string, value: T, until: number) {
    this.delete(key);
    this.entries.set(key, { value, until });
  }

  get(key?: string) {
    if (!key) return undefined;
    const entry = this.entries.get(key);
    if (entry && entry.until > Date.now()) return entry.value;
    this.delete(key);
    return undefined;
  }

  delete(key?: string) {
    if (!key) return;
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    this.onDelete?.(entry.value);
  }

  sweep() {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.until <= now) this.delete(key);
    }
  }
}

export class AttemptBudget {
  private resetAt = 0;
  private used = 0;
  private readonly limit: number;
  private readonly duration: number;

  constructor(limit: number, duration: number) {
    this.limit = limit;
    this.duration = duration;
  }

  take() {
    const now = Date.now();
    if (now >= this.resetAt) {
      this.used = 0;
      this.resetAt = now + this.duration;
    }
    if (this.used >= this.limit) return false;
    this.used += 1;
    return true;
  }
}

