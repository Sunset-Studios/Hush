// Keep the full completion trace. Do not round or drop late intervals.
export function frameBudget(intervals, firstTick) {
  const budgetMs = 16.67;
  let overBudget = 0,
    streak = 0,
    longest = 0,
    worst = 0,
    over20 = 0;
  if (!intervals.length) throw Error("No presentation intervals");
  for (const [index, ms] of intervals.entries()) {
    if (!Number.isFinite(ms) || ms <= 0) throw Error("Invalid frame interval");
    if (ms > intervals[worst]) worst = index;
    if (ms > 20) over20++;
    if (ms > budgetMs) {
      overBudget++;
      longest = Math.max(longest, ++streak);
    } else streak = 0;
  }
  return { budgetMs, overBudget, over20, longest, worstTick: firstTick + worst, intervals };
}

// Measure the dominant refresh spacing independently of the fixed budget.
// Only a multi-refresh gap counts here. A 59.94 Hz display can miss the
// 16.67 ms gate on every refresh without skipping a single one.
export function drawableCadence(stamps, first) {
  if (stamps.length < 2 || !stamps.every((v) => Number.isFinite(v) && v > 0))
    throw Error("Missing displayed frame");
  const intervals = stamps.slice(1).map((s, i) => (s - stamps[i]) * 1000);
  const pacing = frameBudget(intervals, first + 1);
  const sorted = intervals.slice().sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length * 0.5)];
  return {
    pacing,
    median,
    fps: intervals.length / (stamps.at(-1) - stamps[0]),
    p95: sorted[Math.floor(sorted.length * 0.95)],
    max: sorted.at(-1),
    missedRefreshes: intervals.reduce((n, v) => n + Math.max(0, Math.round(v / median) - 1), 0),
  };
}

export function displayGaps(native) {
  const { stages, stamps, first, median } = native;
  // Preserve raw stage times even if the display trace is incomplete.
  // For a missed refresh, compare readiness to the expected next refresh.
  return native.pacing.intervals.flatMap((ms, i) => {
    if (ms < 1.5 * median) return [];
    const target = stamps[i] + median / 1000;
    const [queued, acquired, gpuEnd] = stages[i + 1].map((t) => (t ? (t - target) * 1000 : null));
    return [{ serial: first + i + 1, ms, queued, acquired, gpuEnd }];
  });
}

export function checkBudget(name, trace) {
  if (!process.env.HUSHC_FRAME_BUDGET) return;
  const { overBudget, intervals, budgetMs } = trace;
  if (overBudget) {
    console.error(
      `FAIL ${name} ${overBudget}/${intervals.length} intervals exceeded ${budgetMs} ms`
    );
    // Continue collecting other backends and run the normal teardown.
    process.exitCode = 1;
  }
}
