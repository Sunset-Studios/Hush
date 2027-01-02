// One simulation step in flight. Start work immediately after delivery,
// and spend any remaining slack before the next canvas update.
const period = 1000 / 60;
const noop = () => {};
const sleep = (ms) =>
  globalThis.scheduler?.postTask
    ? scheduler.postTask(noop, { delay: ms, priority: "user-blocking" })
    : new Promise((resolve) => setTimeout(resolve, ms));
// Recover from a slow producer without adding another frame to the queue.
// Open up to 3 ms of headroom immediately, then return to the normal
// display phase over several frames instead of paying the delay at once.
export class UploadPacer {
  reserve = 0;
  deadline(target, cost) {
    if (!Number.isFinite(target) || !(cost > 0 && cost < 100)) {
      this.reserve = 0;
      return target;
    }
    this.reserve = Math.max(0, this.reserve - 0.25, Math.min(3, cost - period + 2));
    return target - this.reserve;
  }
}

// Absolute epoch deadlines make time spent on IPC part of the budget.
// Ignore stale samples and discontinuities after a pause or display change.
export async function waitForUpload(
  deadline,
  now = performance.timeOrigin + performance.now(),
  wait = sleep
) {
  const remaining = deadline - now;
  if (remaining > 0.5 && remaining <= period * 1.5) await wait(remaining - 0.3);
}

// Follow the compositor's clock without serializing GPU work behind a
// second animation callback. Missed callbacks must not halve the estimate.
export class DisplayClock {
  update(time) {
    const interval = time - this.last;
    this.last = time;
    if (!(interval >= 4 && interval <= 25)) {
      this.intervalMs = 0;
      return;
    }
    this.intervalMs =
      this.intervalMs && Math.abs(interval - this.intervalMs) < 1
        ? this.intervalMs * 0.9 + interval * 0.1
        : interval;
  }
  sample(now = performance.now()) {
    if (!this.intervalMs || now - this.last > 40) return null;
    return [performance.timeOrigin + this.last, this.intervalMs];
  }
}
export class FramePacer {
  constructor(delay = sleep) {
    this.delay = delay;
    this.reset();
  }
  reset(now = performance.now()) {
    this.target = now + period;
    this.overshoot = 0;
    this.completed = null;
    this.guarded = 0;
    this.lead = 1;
    this.idle = 0;
    this.gpuMs = 0;
    this.deviation = 0;
    this.jitter = 0;
    this.reserve = 0;
    this.synced = false;
  }
  // A fast rise and slow decay leave extra room for composition
  // when GPU time varies. Never change simulation dt or graph quality.
  sample(ms) {
    if (!(ms > 0 && Number.isFinite(ms))) return;
    const bounded = Math.min(ms, period * 2);
    if (!this.gpuMs) this.gpuMs = bounded;
    const delta = bounded - this.gpuMs;
    this.gpuMs += delta * (delta > 0 ? 0.15 : 0.05);
    this.deviation += 0.1 * (Math.abs(delta) - this.deviation);
    const pressure = Math.max(0, this.gpuMs + 2 * this.deviation + this.lead - period * 0.8);
    this.reserve = Math.min(2, this.jitter + pressure * 0.4);
  }
  // Phase lock the submission deadline to just before a refresh.
  // Bound correction so a monitor switch cannot trigger a catch-up burst.
  align(display, now = performance.now()) {
    this.synced = false;
    if (!Array.isArray(display) || !Number.isFinite(display[0]) || !Number.isFinite(display[1]))
      return;
    const base = display[0] - performance.timeOrigin;
    const spacing = display[1];
    if (!(spacing >= 4 && spacing <= 25 && Math.abs(now - base) < 55)) return;
    const target = base + Math.round((this.target + 2 - base) / spacing) * spacing - 2;
    this.target += Math.max(-0.35, Math.min(0.35, (target - this.target) * 0.25));
    this.synced = true;
  }
  // Leave room for compositor jitter both at publication and on the
  // first subsequent draw. Re-lock gradually instead of paying the
  // entire phase adjustment back in the next frame.
  switching() {
    this.guarded = 2;
  }
  deadline() {
    return this.guarded && this.completed != null
      ? Math.min(this.target, this.completed + period - 2.5)
      : this.target;
  }
  async wait(profile, display) {
    this.align(display);
    if (profile) this.sample(profile.compute + profile.render);
    const ready = performance.now();
    const slack = this.deadline() - this.lead - this.reserve - ready;
    // Learn systematic timer lateness separately from the GPU and
    // compositor. A suspended tab must never bias future frames.
    const delay = slack - this.overshoot;
    if (delay >= 0.25 && delay <= 50) {
      await this.delay(delay);
      const late = Math.min(2, Math.max(0, performance.now() - ready - delay));
      this.overshoot += (late - this.overshoot) / 8;
    }
    this.paint = performance.now();
    this.idle = this.paint - ready;
  }
  finish(now = performance.now()) {
    // Estimate the cost of presenting a completed frame. Clamp outliers
    // and retire old deadlines after a stall, without skipping physics.
    this.jitter += 0.125 * (Math.min(2, Math.abs(now - this.paint - this.lead)) - this.jitter);
    this.lead = 0.875 * this.lead + 0.125 * Math.min(4, now - this.paint);
    this.target = Math.max(this.deadline() + period, now + period / 2);
    if (this.guarded) this.guarded--;
    this.completed = now;
  }
}
