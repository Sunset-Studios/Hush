import { task_limits } from "./task_limits.js";
import { api_rate } from "./gateway_usage.js";

export class TaskBudgetError extends Error {}

export class TaskBudget {
  constructor(limits, stats, save) {
    this.limits = task_limits(limits);
    this.stats = stats;
    this.prices = null;
    this.save = save;
  }
  begin(model) {
    const { stats, limits } = this;
    if (stats.requests >= limits.requests) throw new TaskBudgetError("Task request limit reached.");
    if ((limits.tokens || limits.usd) && (stats.incomplete || stats.unreported))
      throw new TaskBudgetError("Task stopped: missing usage for a previous request.");
    if (limits.tokens && stats.input + stats.output >= limits.tokens)
      throw new TaskBudgetError("Task token limit reached.");
    if (limits.usd) {
      if (!this.prices || !api_rate(model, this.prices))
        throw new TaskBudgetError(`Cannot enforce cost limit: no API pricing for ${model}.`);
      if (stats.estimated_usd >= limits.usd)
        throw new TaskBudgetError("Estimated task cost limit reached.");
    }
    stats.requests++;
    if (limits.tokens || limits.usd) stats.unreported = true;
    this.save();
  }
  finish(model, input, output) {
    const { stats } = this;
    delete stats.unreported;
    if (this.limits.usd) {
      const rate = api_rate(model, this.prices);
      stats.estimated_usd =
        (stats.estimated_usd ?? 0) +
        (stats.input - input) * rate.input_cost_per_token +
        (stats.output - output) * rate.output_cost_per_token;
    }
    this.save();
  }
}

export function task_action(name, text, task) {
  if (typeof text !== "string" || !text.trim() || text.length > 12000)
    throw new Error("Provide nonempty text up to 12000 characters.");
  text = text.trim();
  if (name === "update_plan") {
    const milestones = text.split("\n").map((line) => line.trim());
    if (
      milestones.length > 10 ||
      milestones.some((line) => !/^(done|working|pending|verifying): .{1,160}$/.test(line))
    )
      throw new Error("Use 1–10 lines: status: title (up to 160 characters).");
    return {
      ...task,
      milestones,
      status: milestones.some((line) => line.startsWith("verifying:")) ? "verifying" : "working",
    };
  }
  if (name === "ask_user")
    return {
      ...task,
      status: "waiting_for_user",
      question: text,
      question_id: crypto.randomUUID(),
    };
  return { ...task, status: name === "report_blocker" ? "blocked" : "completed", outcome: text };
}
