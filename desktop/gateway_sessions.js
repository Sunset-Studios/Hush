import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { validate_worktree } from "./gateway_git.js";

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
    if (this.removed) return;
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600, flush: true });
    renameSync(temp, this.file);
  }

  remove() {
    rmSync(this.file, { force: true });
    this.removed = true;
  }

  progress({ label, state }) {
    const turn = this.data.entry.turns.at(-1);
    if (state === "reply") {
      turn.reply = label;
      this.save();
    } else if (state === "running" || turn.steps.at(-1)?.state !== "running") {
      turn.steps.push({ label, state });
      if (state === "running") this.save();
    } else turn.steps.at(-1).state = state;
  }
}

export class GatewaySessions {
  constructor(gateway, directory) {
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
        project: data.request.project ?? null,
      }));
  }

  restoring() {
    for (const record of this.records.values()) {
      if (record.data.request.project && (!record.owner || record.validating)) return true;
    }
    return false;
  }

  finish(sender, id) {
    const checkpoint = this.records.get(id);
    if (checkpoint?.owner !== sender) return;
    checkpoint.remove();
    this.records.delete(id);
  }

  async run(sender, action, input, projects) {
    const gateway = this.gateway;
    const restoring = action === "resumeSession";
    const id = restoring ? input : input.run_id;
    let checkpoint = this.records.get(id);
    if (restoring) {
      if (!checkpoint || checkpoint.owner) throw new Error("Session is not pending.");
    } else {
      if (checkpoint) throw new Error("Session is already pending.");
      const { entry, started, ...request } = input;
      if (action === "chat") delete request.project;
      checkpoint = new SessionCheckpoint(this.directory, {
        request,
        entry,
        started,
        folder: request.project ? projects[0].folder : null,
      });
      checkpoint.save();
      this.records.set(id, checkpoint);
    }
    checkpoint.owner = sender;
    const { request, folder } = checkpoint.data;
    const { project } = request;
    const run_id = `${sender.id}:${id}`;
    let detached = false;
    const cancel = () => {
      detached = true;
      gateway.runs.get(run_id)?.controller.abort();
    };
    sender.once("destroyed", cancel);
    sender.once("did-start-navigation", cancel);
    try {
      if (checkpoint.data.completed) return checkpoint.data.completed;
      if (restoring && project) {
        checkpoint.validating = true;
        if (!projects?.some((item) => item.folder === folder))
          throw new Error("Original project unavailable.");
        if (project !== folder) await validate_worktree(folder, project);
        checkpoint.validating = false;
      }
      if (checkpoint.removed || detached || sender.isDestroyed())
        throw new Error("Request aborted.");
      const result = await gateway.invoke(
        project ? "agent" : "chat",
        { ...request, run_id },
        (progress) => {
          checkpoint.progress(progress);
          if (!sender.isDestroyed()) sender.send("hush:activity", { ...progress, id });
        },
        project,
        checkpoint
      );
      if (gateway.controller.signal.aborted || detached) return null;
      if (typeof result?.choices?.[0]?.message?.content !== "string")
        throw new Error("No text returned by the model.");
      checkpoint.data.completed = {
        choices: [{ message: { content: result.choices[0].message.content } }],
        turn_usage: result.turn_usage,
        summary: result.summary,
        summary_error: result.summary_error,
      };
      checkpoint.save();
      return result;
    } catch (error) {
      if (gateway.controller.signal.aborted || detached) return null;
      this.finish(sender, id);
      throw error;
    } finally {
      if (detached) checkpoint.owner = null;
      sender.off("destroyed", cancel);
      sender.off("did-start-navigation", cancel);
    }
  }
}
