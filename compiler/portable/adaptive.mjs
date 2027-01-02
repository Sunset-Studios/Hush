// The display ring stores serial, presented, queued, acquired and GPU end
// in seconds. Leave eight submissions for the drawable queue to drain.
export function displayWindow(trace, serial) {
  const end = serial - 8;
  const latencies = [];
  let last,
    late = 0;
  for (let id = end - 60; id <= end; id++) {
    const k = (id % 16384) * 5;
    const shown = trace[k + 1],
      queued = trace[k + 2];
    if (trace[k] !== id || !(shown >= queued && queued > 0)) return;
    if (last !== undefined) {
      const gap = (shown - last) * 1000;
      if (!(gap > 0 && gap < 250)) return; // Pause, restart or invalid sample.
      if (gap > 25) late++;
      latencies.push((shown - queued) * 1000);
    }
    last = shown;
  }
  return { p95: latencies.sort((a, b) => a - b)[56], late };
}

// Three disjoint windows reject isolated stalls and shader warmup.
export class AdaptivePlans {
  constructor(previousMs = null, previousDisplay = null) {
    this.previousDisplay = previousDisplay;
    this.displayStreak = 0;
    this.previousMs = previousMs;
    this.window = [];
    this.ready = [];
    this.deferredReviews = 0;
    this.pendingReview = null;
    this.reference = null;
    this.untilReview = previousMs ? 3600 : 600;
    this.cooldown = 0;
    this.streak = 0;
    this.reason = null;
  }
  reviewed() {
    // A comparison that retained the current plan still measured it. Use
    // the normal review period, keeping drift and rollback checks live.
    this.untilReview = 3600 - this.cooldown;
  }
  // Preserve the trigger while replay cannot fit alongside live work.
  // A verified rollback requires no search and always has priority.
  defer(trigger) {
    if (!(this.readyP95 > (1000 / 60) * 0.75 - 2)) return false;
    if (!this.pendingReview || this.pendingReview.reason === "periodic")
      this.pendingReview = trigger;
    this.deferredReviews++;
    return true;
  }
  observe(ms, contactRate, display, readyMs) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    if (this.cooldown > 0) {
      this.cooldown--;
      return;
    }
    if (display) {
      this.lastDisplay = display;
      const reference = this.previousDisplay;
      const regression =
        display.late >= (reference?.late ?? 0) + 2 ||
        (reference && display.p95 > reference.p95 + 1000 / 60);
      this.displayStreak = regression ? this.displayStreak + 1 : 0;
      if (this.displayStreak >= 3) {
        this.displayStreak = 0;
        const trigger = { reason: "presentation", display, reference };
        if (!this.previousMs && this.defer(trigger)) return;
        this.trigger = trigger;
        this.pendingReview = null;
        this.cooldown = 1800;
        return this.previousMs ? "revertPlan" : "tune";
      }
    }
    this.untilReview--;
    this.window.push(ms);
    if (Number.isFinite(readyMs) && readyMs > 0) this.ready.push(readyMs);
    if (Number.isFinite(contactRate) && contactRate >= 0) {
      this.contacts ??= [];
      this.contacts.push(contactRate);
    }
    if (this.window.length < 60) return;
    const median = this.window.sort((a, b) => a - b)[30];
    this.window = [];
    this.readyP95 = this.ready.length === 60 ? this.ready.sort((a, b) => a - b)[56] : undefined;
    this.ready = [];
    this.reference ??= median;
    const slower = (base) => base > 0 && median > Math.max(base * 1.3, base + 1);
    // Collision impulses per particle are already returned with each frame.
    // Only compare complete windows, without requesting GPU state readbacks.
    const rate = this.contacts?.length === 60 ? this.contacts.sort((a, b) => a - b)[30] : null;
    this.contacts = [];
    this.contactReference ??= rate;
    const shift =
      rate != null &&
      Math.abs(rate - this.contactReference) > Math.max(0.02, 0.5 * this.contactReference);
    const reason = slower(this.previousMs)
      ? "revertPlan"
      : shift
        ? "contacts"
        : slower(this.reference)
          ? "tune"
          : this.untilReview <= 0
            ? "periodic"
            : null;
    if (reason !== this.reason) this.streak = 0;
    this.reason = reason;
    const confirmed = reason && (reason === "periodic" || ++this.streak >= 3);
    const trigger =
      confirmed && (!this.pendingReview || reason !== "periodic")
        ? {
            reason,
            median,
            rate,
            reference: this.reference,
            contactReference: this.contactReference,
          }
        : this.pendingReview;
    if (!trigger || (reason === "revertPlan" && !confirmed)) return;
    if (trigger.reason !== "revertPlan" && this.defer(trigger)) return;
    this.pendingReview = null;
    this.trigger = trigger;
    this.untilReview = 1800;
    this.streak = 0;
    this.cooldown = 1800;
    this.reference = median;
    this.contactReference = rate;
    return trigger.reason === "revertPlan" ? reason : "tune";
  }
}
