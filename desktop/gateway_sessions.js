import { task_limits } from "./task_limits.js";
import { apply_progress, new_question } from "./gateway_progress.js";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { has_conflicts, validate_worktree } from "./gateway_git.js";

class SessionCheckpoint {
  constructor(directory, data) {
    const { entry, request } = data;
    if (
      typeof entry?.id !== "string" ||
      !/^[a-f0-9-]{36}$/.test(entry.id) ||
      entry.id !== request?.run_id ||
      !Array.isArray(entry.turns) ||
      !entry.turns.at(-1)?.running ||
      typeof request.model !== "string" ||
      (request.project != null &&
        (!path.isAbsolute(request.project) || !path.isAbsolute(data.folder))) ||
      !Array.isArray(entry.turns.at(-1).steps) ||
      !Array.isArray(request.messages)
    )
      throw new Error("Invalid pending session.");
    this.file = path.join(directory, `${entry.id}.json`);
    this.data = data;
    this.owner = null;
    this.execution = null;
    this.run_id = null;
    this.removed = false;
    this.validating = false;
  }

  static load(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const sessions = new Map();
    for (const name of readdirSync(directory)) {
      if (/^[a-f0-9-]{36}\.json\.tmp$/.test(name)) rmSync(path.join(directory, name));
      if (!name.endsWith(".json")) continue;
      try {
        const data = JSON.parse(readFileSync(path.join(directory, name), "utf8"));
        const session = new SessionCheckpoint(directory, data);
        if (path.basename(session.file) !== name) throw new Error("Session ID mismatch.");
        const last = data.entry.turns.at(-1).steps.at(-1);
        if (last?.state === "running") last.state = "interrupted";
        sessions.set(data.entry.id, session);
      } catch (error) {
        console.error(`Cannot restore session ${name}:`, error.message);
      }
    }
    return sessions;
  }

  save() {
    if (this.removed || this.data.request.transient) return;
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600, flush: true });
    renameSync(temp, this.file);
  }

  remove() {
    if (!this.data.request.transient) rmSync(this.file, { force: true });
    this.removed = true;
  }

  attach(sender) {
    this.owner = sender;
    this.detach = () => {
      sender.off("destroyed", this.detach);
      sender.off("render-process-gone", this.detach);
      sender.off("did-start-navigation", navigate);
      this.owner = null;
    };
    const navigate = (details) => {
      if (details?.isMainFrame !== false && !details?.isSameDocument) this.detach();
    };
    sender.once("destroyed", this.detach);
    sender.once("render-process-gone", this.detach);
    sender.on("did-start-navigation", navigate);
  }

  notify(progress) {
    if (!this.owner || this.owner.isDestroyed()) return;
    try {
      this.owner.send("hush:activity", { ...progress, id: this.data.entry.id });
    } catch (error) {
      console.warn("Session panel disconnected:", error.message);
      this.detach();
    }
  }

  get task() {
    return this.data.entry.turns.at(-1).task;
  }

  async wait_for_answer(signal) {
    signal.throwIfAborted();
    const pending = Promise.withResolvers();
    const abort = () => pending.reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    this.resolve_answer = pending.resolve;
    try {
      await pending.promise;
    } finally {
      signal.removeEventListener("abort", abort);
      this.resolve_answer = null;
    }
  }

  progress(event) {
    apply_progress(this.data.entry.turns.at(-1), event);
    if (
      (event.state === "task" && !this.data.completed) ||
      event.state === "reply" ||
      event.state === "running"
    )
      this.save();
  }
}

export class GatewaySessions {
  constructor(gateway, directory, restart, notify) {
    this.notify = notify;
    this.restart = restart;
    this.gateway = gateway;
    this.directory = directory;
    this.records = SessionCheckpoint.load(directory);
  }

  pending() {
    return [...this.records.values()]
      .filter((item) => !item.owner)
      .map(({ data }) => ({
        entry: data.entry,
        started: data.started,
        ...(data.request.transient ? { transient: true } : {}),
        project: data.request.project ?? null,
      }));
  }

  restoring() {
    for (const record of this.records.values()) {
      if (
        record.data.request.project &&
        (!record.execution || record.validating) &&
        !record.data.completed
      )
        return true;
    }
    return false;
  }

  finish(sender, id) {
    const checkpoint = this.records.get(id);
    if (checkpoint?.owner !== sender) return;
    checkpoint.remove();
    checkpoint.detach();
    this.records.delete(id);
  }

  answer(sender, { id, question_id, text }) {
    const record = this.records.get(id);
    if (
      !record ||
      record.owner !== sender ||
      !record.resolve_answer ||
      !question_id ||
      record.task?.question_id !== question_id
    )
      throw new Error("This question is no longer pending.");
    if (typeof text !== "string" || !text.trim() || text.length > 12000)
      throw new Error("Enter a reply up to 12000 characters.");
    const { question, ...task } = record.task;
    delete task.question_id;
    task.status = "working";
    const answer = text.trim();
    const event = { state: "task", task, question, answer };
    const turn = record.data.entry.turns.at(-1);
    const previous = turn.task;
    record.data.activity.push({ role: "user", content: answer });
    try {
      record.progress(event);
    } catch (error) {
      record.data.activity.pop();
      turn.task = previous;
      turn.steps.splice(-2);
      throw error;
    }
    record.notify(event);
    record.resolve_answer();
  }

  stop(sender, id) {
    const checkpoint = this.records.get(id);
    if (checkpoint?.owner !== sender) return;
    this.finish(sender, id);
    checkpoint.stop_waiting?.();
    if (this.gateway.runs.has(checkpoint.run_id))
      return this.gateway.invoke("stop", checkpoint.run_id);
  }

  async run(sender, action, input, projects) {
    const restoring = action === "resumeSession";
    const id = restoring ? input : input.run_id;
    let checkpoint = this.records.get(id);
    if (restoring) {
      if (!checkpoint || checkpoint.owner) throw new Error("Session is not pending.");
    } else {
      if (checkpoint) throw new Error("Session is already pending.");
      const { entry, started, ...request } = input;
      if (action === "chat") delete request.project;
      if (request.project) {
        request.limits = task_limits(request.limits);
        const turn = entry.turns.at(-1);
        turn.task = { objective: turn.text, status: "working", limits: request.limits };
      }
      checkpoint = new SessionCheckpoint(this.directory, {
        request,
        entry,
        started,
        folder: request.project ? projects[0].folder : null,
      });
      checkpoint.save();
      this.records.set(id, checkpoint);
    }
    checkpoint.attach(sender);
    const attachment = checkpoint.detach;
    if (!restoring && checkpoint.task) checkpoint.notify({ state: "task", task: checkpoint.task });
    if (restoring) {
      checkpoint.notify({ state: "snapshot", turn: checkpoint.data.entry.turns.at(-1) });
    }
    if (!checkpoint.execution) {
      checkpoint.run_id = `${sender.id}:${id}`;
      const replay = checkpoint.data.completed;
      checkpoint.execution = this.execute(checkpoint, restoring, projects).then((result) => {
        if (result && !replay && !checkpoint.removed) {
          let outcome = checkpoint.task?.status ?? "reply";
          if (result.paused) outcome = "paused";
          else if (result.conflict) outcome = "conflict";
          else if (result.interruption) outcome = "failed";
          const { request, entry } = checkpoint.data;
          const previous = request.summary?.previous?.slice(-240);
          let preview = result.summary;
          if (previous && preview?.startsWith(`${previous} `)) preview = preview.slice(previous.length);
          this.notify?.({ outcome, preview: request.transient ? undefined : preview?.trim() || result.choices?.[0]?.message?.content || entry.turns.at(-1)?.text });
        }
        return result;
      });
    }
    try {
      const result = await checkpoint.execution;
      if (checkpoint.detach !== attachment) return null;
      if (checkpoint.removed) return { stopped: true };
      if (!checkpoint.owner) return null;
      if (checkpoint.data.request.transient) this.finish(sender, id);
      return result;
    } catch (error) {
      if (checkpoint.detach !== attachment) return null;
      if (checkpoint.removed) return { stopped: true };
      this.finish(sender, id);
      throw error;
    }
  }

  async execute(checkpoint, restoring, projects, can_restart = true) {
    const { gateway } = this;
    const { request, folder, completed } = checkpoint.data;
    const { project } = request;
    if (completed) return completed;
    try {
      if (restoring) {
        if (project) {
          checkpoint.validating = true;
          if (!projects?.some((item) => item.folder === folder))
            throw new Error("Original project unavailable.");
          if (project !== folder) await validate_worktree(folder, project);
          checkpoint.validating = false;
        }
        if (checkpoint.removed) throw new Error("Stopped by you.");
        this.progress(checkpoint, {
          state: "status",
          label: "Gateway restarted. Resuming from checkpoint.",
        });
      }
      const result = await gateway.invoke(
        project ? "agent" : "chat",
        { ...request, run_id: checkpoint.run_id },
        (progress) => this.progress(checkpoint, progress),
        project,
        checkpoint
      );
      gateway.controller.signal.throwIfAborted();
      if (typeof result?.choices?.[0]?.message?.content !== "string")
        throw new Error("No text returned by the model.");
      checkpoint.data.completed = {
        choices: [{ message: { content: result.choices[0].message.content } }],
        turn_usage: result.turn_usage,
        summary: result.summary,
        summary_error: result.summary_error,
      };
    } catch (error) {
      if (checkpoint.removed) throw error;
      if (gateway.controller.signal.aborted) {
        if (!gateway.error) return null;
        const last = checkpoint.data.entry.turns.at(-1).steps.at(-1);
        if (last?.state === "running")
          this.progress(checkpoint, { state: "interrupted", label: last.label });
        if (can_restart && this.restart) {
          checkpoint.validating = true;
          this.progress(checkpoint, {
            state: "status",
            label: `Gateway stopped: ${gateway.error} Restarting…`,
          });
          checkpoint.save();
          const stopped = Promise.withResolvers();
          checkpoint.stop_waiting = () => stopped.resolve(null);
          const restarting = (gateway.restarting ??= this.restart(gateway).then((next) => {
            if (next && this.gateway === gateway) this.gateway = next;
            return next;
          }));
          const next = await Promise.race([restarting, stopped.promise]);
          checkpoint.stop_waiting = null;
          if (!next || checkpoint.removed) return null;
          if (next.state === "ready") return this.execute(checkpoint, true, projects, false);
          return { paused: `Gateway restart failed: ${next.error}` };
        }
        return { paused: `Gateway stopped: ${gateway.error}` };
      }
      checkpoint.data.completed = {
        interruption: error.message,
        turn_usage: checkpoint.data.turn_usage,
      };
    }
    if (checkpoint.task) {
      const status = checkpoint.data.completed.interruption
        ? "failed"
        : (checkpoint.data.task_status ?? "completed");
      this.progress(checkpoint, { state: "task", task: { ...checkpoint.task, status } });
    }
    if (project && !checkpoint.validating && !checkpoint.removed && (await has_conflicts(project)))
      checkpoint.data.completed.conflict = true;
    checkpoint.save();
    return checkpoint.data.completed;
  }

  progress(checkpoint, progress) {
    const waiting = new_question(checkpoint.task, progress);
    checkpoint.progress(progress);
    if (waiting && !checkpoint.removed) this.notify?.({ outcome: "waiting", preview: checkpoint.data.request.transient ? undefined : checkpoint.task.question });
    checkpoint.notify(progress);
  }
}
