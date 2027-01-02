import { nativeImage } from "electron";
import { presenter } from "../../desktop/gateway_display.js";
import { drawableCadence, displayGaps, checkBudget } from "./hushc_pacing.mjs";
import { setTimeout as delay } from "node:timers/promises";
export async function measureDisplay(panel, stats, count, last, name) {
  const display = presenter(panel);
  if (!display) {
    if (process.env.HUSHC_NATIVE_PRESENT === "1") throw Error("Native presentation unavailable");
    return;
  }
  last ??= display.serial;
  const first = last - count + 1;
  if (first < 1 || count > 16384) throw Error("Native trace out of range");
  let data;
  const read = (i, field = 0) => data.readDoubleLE((i % 16384) * 40 + field * 8);
  for (let i = 0; i < 100; i++) {
    data = display.stamps();
    if (data.length !== 16384 * 40)
      throw Error("Rebuild the native preview with npm run build:metal");
    if (read(last) === last && read(last, 1) && read(last, 4)) break;
    await delay(10);
  }
  const stamps = [],
    missing = [];
  for (let serial = first; serial <= last; serial++) {
    const seconds = read(serial) === serial ? read(serial, 1) : 0;
    if (!seconds) missing.push(serial);
    stamps.push(seconds);
  }
  const stages = stamps.map((_, i) => [2, 3, 4].map((field) => read(first + i, field)));
  const native = (stats.native = { first, last, missing, stamps, stages });
  if (missing.length || stamps.some((v, i) => i && v <= stamps[i - 1])) {
    console.error("FAIL native drawable sequence", name, missing.length);
    process.exitCode = 1;
  } else {
    Object.assign(native, drawableCadence(stamps, first));
    // Combine durations, never subtract the native monotonic clock from JS.
    const total = stamps
      .map((shown, i) => (shown - stages[i][0]) * 1000 + display.producerMs[(first + i) % 16384])
      .filter(Number.isFinite)
      .sort((a, b) => a - b);
    if (total.length) {
      native.requestToDisplayMs = {
        count: total.length,
        median: total[Math.floor(total.length / 2)],
        p95: total[Math.ceil(total.length * 0.95) - 1],
        max: total.at(-1),
      };
      console.log("Request to display", name, native.requestToDisplayMs);
    }
    const intervals = native.pacing.intervals;
    native.gaps = displayGaps(native);
    for (const change of stats.changes) {
      const index = change.index ?? change.tick - stats.firstTick - 1;
      change.displayGap = intervals[index - 1];
      change.displayFollowing = intervals[index];
    }
    console.log("Native display", name, native.fps, native.p95, native.max);
    if (native.fps < 59 || native.missedRefreshes) {
      console.error("FAIL native cadence", name, native.fps, native.missedRefreshes);
      if (process.env.HUSHC_FRAME_BUDGET) process.exitCode = 1;
    }
    checkBudget(name + " drawable", native.pacing);
  }
  return nativeImage.createFromBitmap(display.pixels(), {
    width: display.width,
    height: display.height,
  });
}
