import { mint, muted, white, ink, line, inset, surface } from "./widgets.js";

export function create_build_run(widgets, initial, open, menu_header, get_model) {
  const api = window.hush;
  const { button, icon, label, box, redraw, field, set_value } = widgets;
  const jobs = new Map();
  let current;
  let displayed;

  function activity({ id, state, label, checkout, branch }) {
    for (const job of jobs.values()) {
      if (job.id !== id) continue;
      if (state === "target") Object.assign(job, { checkout, branch });
      if (state === "discovering") job.status = "Inspecting project";
      if (state === "running") job.output = label;
      if (state === "build" || state === "run") {
        job.status = state === "build" ? "Building" : "Running";
        job.command = label;
        job.output = "";
      }
      if (state === "output") job.output = label.replace(/\x1b\[[0-9;]*m/g, "");
      redraw();
      return;
    }
  }
  api?.onActivity(activity);

  async function start(project, configure = false, review = null) {
    const model = get_model();
    if (!model) return;
    const previous = jobs.get(project.path);
    if (
      previous?.busy ||
      (previous?.proposal && previous.project.branch === project.branch && !configure && !review)
    ) {
      current = previous;
      open("build");
      return;
    }
    const job = {
      project,
      id: crypto.randomUUID(),
      busy: true,
      status: "Checking checkout",
      output: "",
    };
    current = job;
    jobs.set(project.path, job);
    open("build");
    try {
      const result = await api.build({
        run_id: job.id,
        folder: project.folder,
        model,
        configure,
        key: review?.key,
        approved: review?.proposal,
      });
      if (result?.proposal) {
        job.key = result.key;
        job.proposal = { ...result.proposal };
        job.status = "Review commands";
      } else job.status = "Finished";
    } catch (error) {
      job.failed = !job.stopping;
      job.status = job.stopping ? "Stopped" : "Failed";
      if (!job.stopping)
        job.output = error.message.replace(/^Error invoking remote method .*?Error: /, "");
    } finally {
      job.busy = false;
      redraw();
    }
  }

  function launcher(project, x) {
    const job = jobs.get(project.path);
    const busy = job?.busy;
    const reviewing = job?.proposal && job.project.branch === project.branch;
    const title = busy ? "View progress" : reviewing ? "Review commands" : "Build & Run";
    const hovered = button(
      title,
      x,
      8,
      34,
      34,
      () => start(project, widgets.shift_click),
      "#203933"
    );
    icon(busy ? "terminal" : reviewing ? "edit" : "play", x + 17, 25, 18, mint);
    if (hovered) widgets.tooltip(busy ? title : `${title} · Shift-click to configure`);
  }

  function draw_header(job, w, compact) {
    menu_header(w, "Build & Run");
    const color = job.failed ? "#ffadab" : job.stopping ? muted : mint;
    const badge = Math.min(w - 184, job.status.length > 10 ? 152 : 102);
    const x = w - 54 - badge;
    box(x, 15, badge, 24, job.failed ? "#40282e" : job.stopping ? surface : "#203933", null, 12);
    box(x + 11, 24, 6, 6, color, null, 3);
    label(job.status, x + 24, 27, 12, color, 550, badge - 30);

    const y = compact ? 74 : 85;
    const branch = job.branch ?? job.project.branch;
    const name_width = branch ? (w - 88) * 0.56 : w - 80;
    box(18, y - 10, 38, 38, surface, line, 10);
    icon("folder", 37, y + 9, 20, mint);
    const width = label(job.project.name, 68, y, 15, white, 600, name_width);
    if (branch) {
      icon("branch", 84 + width, y, 14, muted);
      label(branch, 96 + width, y, 12, muted, 500, w - width - 114);
    }
    label(job.checkout || job.project.path, 68, y + 20, 12, muted, 450, w - 86);
  }

  function draw_commands(job, w, h, compact) {
    const plan = job.proposal;
    const top = compact ? 121 : 149;
    const gap = Math.min(100, (h - top - 105) / 2);
    box(31, top, 1, gap, line, null, 0);
    for (const name of ["build", "run"]) {
      if (displayed !== job) {
        initial[name] = plan[name];
        set_value(name, plan[name]);
      }
      const build = name === "build";
      const y = build ? top : top + gap;
      box(18, y - 13, 27, 27, build ? surface : "#203933", null, 14);
      icon(build ? "layers" : "play", 31.5, y, 15, build ? white : mint);
      label(build ? "Build" : "Run", 56, y, 14, white, 600);
      if (build) label("Optional", 99, y, 12, muted);
      field(
        name,
        build ? "Skip build" : "Enter a command",
        56,
        y + 15,
        w - 74,
        compact ? 34 : 42,
        13,
        "command",
        false,
        (value) => (plan[name] = value)
      );
    }
    displayed = job;
    const note = top + gap * 2;
    label("Only run commands you trust.", 18, note, 13, white, 550);
    label(
      job.branch
        ? "Runs in the folder above. Saved for this branch."
        : "Runs and saves commands for the folder above.",
      18,
      note + 19,
      12,
      muted,
      450,
      w - 36
    );
  }

  function draw_output(job, w, h, compact) {
    const top = compact ? 119 : 139;
    box(18, top, w - 36, h - top - 82, inset, line);
    icon("terminal", 40, top + 20, 16, mint);
    label(job.command || "Output", 57, top + 20, 13, white, 500, w - 89, true);
    box(19, top + 40, w - 38, 1, line, null, 0);
    if (initial.build_log !== job.output) {
      initial.build_log = job.output;
      set_value("build_log", job.output, job.output.length);
    }
    field(
      "build_log",
      job.busy ? "Waiting for output..." : "No output",
      32,
      top + 53,
      w - 64,
      h - top - 148,
      13,
      "log",
      true
    );
  }

  function draw_actions(job, w, h) {
    const y = h - 34;
    box(14, h - 67, w - 28, 1, line, null, 0);
    if (job.busy) {
      if (job.stopping) return;
      button(
        "Stop",
        w - 112,
        y - 18,
        94,
        36,
        () => {
          job.stopping = true;
          job.status = "Stopping";
          api.stop(job.id).catch((error) => {
            job.output = error.message;
            job.stopping = false;
            redraw();
          });
        },
        "#40282e",
        "#70434a"
      );
      icon("stop", w - 89, y, 15, "#ffadab");
      label("Stop", w - 73, y, 14, "#ffadab", 600);
      return;
    }
    const narrow = w < 380;
    if (
      button(
        "Configure",
        18,
        y - 18,
        narrow ? 36 : 116,
        36,
        () => start(job.project, true),
        null,
        line
      )
    )
      widgets.tooltip("Configure");
    icon("gear", 36, y, 16, muted);
    if (!narrow) label("Configure", 52, y, 14, white, 500);
    if (!job.proposal) {
      if (button("Build & Run", w - 54, y - 18, 36, 36, () => start(job.project), mint))
        widgets.tooltip("Build & Run");
      icon("play", w - 36, y, 18, ink);
      return;
    }
    button("Discard", w - 239, y - 18, 80, 36, () => {
      jobs.delete(job.project.path);
      open();
    });
    label("Discard", w - 239, y, 14, muted, 500, 80, false, "center");
    const enabled = job.proposal.run.trim();
    if (enabled)
      button("Save & Run", w - 152, y - 18, 134, 36, () => start(job.project, false, job), mint);
    else box(w - 152, y - 18, 134, 36, surface, line, 7);
    icon("play", w - 131, y, 16, enabled ? ink : muted);
    label("Save & Run", w - 115, y, 14, enabled ? ink : muted, 650);
  }

  function draw(w, h) {
    const compact = h < 425;
    draw_header(current, w, compact);
    if (current.proposal) draw_commands(current, w, h, compact);
    else draw_output(current, w, h, compact);
    draw_actions(current, w, h);
  }
  return { launcher, draw };
}
