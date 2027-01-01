import {
  get_panel_height,
  section_header_height,
  expanded_actions_height,
} from "../desktop/tray_bounds.js";
import { task_limits } from "../desktop/task_limits.js";
import { apply_progress } from "../desktop/gateway_progress.js";
import { create_build_run } from "./build_run.js";
import { create_file_picker } from "./file_picker.js";
import { create_quick_actions } from "./quick_actions.js";
import { create_transcript } from "./transcript_view.js";
import { create_widgets, mint, muted, white, ink, line, inset, surface } from "./widgets.js";

async function play_ready_chime() {
  const audio = new AudioContext();
  function note(frequency, at) {
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.frequency.value = frequency;
    volume.gain.setValueAtTime(0, at);
    volume.gain.linearRampToValueAtTime(0.075, at + 0.012);
    volume.gain.exponentialRampToValueAtTime(0.0001, at + 0.32);
    tone.connect(volume).connect(audio.destination);
    tone.start(at);
    tone.stop(at + 0.33);
    return tone;
  }

  try {
    await audio.resume();
    const start = audio.currentTime;
    note(659.25, start);
    const last = note(987.77, start + 0.09);
    await new Promise((resolve) => last.addEventListener("ended", resolve, { once: true }));
  } finally {
    await audio.close();
  }
}

export function mount_hush() {
  const api = window.hush;
  let limits = task_limits(JSON.parse(localStorage.getItem("hush.taskLimits") || "{}"));
  const initial = {};
  let sessions_expanded = false;
  let actions_expanded = false;
  let last_height = 0;

  function preferred_height() {
    const full = !!menu || files.active();
    const sessions = full || sessions_expanded;
    const actions = full || actions_expanded;
    const height = get_panel_height(sessions, actions);
    if (height !== last_height) {
      api?.panelSections(sessions, actions);
      last_height = height;
    }
    return height;
  }

  const widgets = create_widgets(draw, initial, preferred_height);
  const {
    box,
    label,
    button,
    icon,
    field,
    controls,
    set_value,
    redraw,
    focus,
    decorate,
    scroll_list,
    ready,
  } = widgets;
  let selected_action = null;
  const draw_actions = create_quick_actions(
    widgets,
    (action) => {
      if (!action.ask) return run(action);
      selected_action = action;
      set_value("details", "");
      open("details");
      focus("details");
    },
    report
  );
  const model_scroll = { offset: 0 };
  const model_row = 56;
  let model_choices = [];
  const project_scroll = { offset: 0 };
  const session_scroll = { offset: 0 };
  let workspace = { name: "Projects", branch: "", projects: [], path: null };
  const files = create_file_picker(widgets, () => workspace.path, api?.projectFiles);
  window.addEventListener("keydown", files.keydown, true);
  let choosing_project = false;
  let branch_list = null;
  let status = api ? "starting" : "Desktop required";
  let menu = "",
    notice = "",
    error = "",
    page = 0;
  let models = [],
    provider = "",
    query = "",
    model = localStorage.getItem("hush.model") || "",
    spend = null,
    attachments = [],
    attachment_page = 0,
    loading_attachments = 0;
  function build_model() {
    if (!api?.build || status !== "ready") return;
    const connected = (id) =>
      !id.startsWith("account/") && (!id.startsWith("free/") || id.endsWith(":free"));
    return models.includes(model) && connected(model) ? model : models.find(connected);
  }
  const builds = create_build_run(widgets, initial, open, menu_header, build_model);
  let history = [];
  const runs = new Map();
  let rows = [];
  let session = null;
  let composer_revision = 0;
  let viewing = null;
  let transcript = null;
  const history_key = () => `hush.sessions:${workspace.path || ""}`;
  const legacy = JSON.parse(localStorage.getItem("hush.history") || "[]");
  function update_rows() {
    const key = history_key();
    rows = history.filter((entry) => !runs.has(entry.id));
    for (const run of runs.values()) {
      if (run.key === key) rows.unshift(run.entry);
    }
  }
  function load_history() {
    session_scroll.offset = 0;
    history = JSON.parse(localStorage.getItem(history_key()) || "[]");
    update_rows();
  }
  load_history();
  let saving = false;
  const prompt = () => controls.prompt;
  const providers = {
    free: "OpenRouter",
    gemini: "Gemini",
    openai: "OpenAI",
    anthropic: "Anthropic",
  };
  const provider_colors = {
    free: mint,
    gemini: "#91baff",
    openai: mint,
    anthropic: "#ffad8c",
    custom: muted,
  };
  let device_code = "";

  function publish_turn({ id, model, turns }) {
    const update = { id, model, index: turns.length - 1, turn: turns.at(-1) };
    api.updateSession(update).catch(report);
    if (viewing?.id === id) transcript?.update(update);
  }

  function tray_status(completed = false, event) {
    const waiting = Array.from(runs.values()).some(
      (run) => run.entry.turns.at(-1).task?.status === "waiting_for_user"
    );
    api.sessionStatus(
      waiting ? "waiting" : runs.size ? "running" : completed ? "ready" : "idle",
      event
    );
  }

  api?.onActivity(({ id, ...event }) => {
    const run = runs.get(id);
    if (!run) return;
    apply_progress(run.entry.turns.at(-1), event);
    if (event.state === "task" || event.state === "snapshot") {
      const state = run.entry.turns.at(-1).task?.status;
      tray_status(
        false,
        event.state === "task" && state === "waiting_for_user" ? "waiting" : undefined
      );
    }
    publish_turn(run.entry);
    redraw();
  });
  api?.onDeviceCode((code) => {
    if (menu !== "account" || !saving) return;
    device_code = code;
    redraw();
  });
  let model_request = 0;
  async function refresh_models() {
    const request = ++model_request;
    const { data } = await api.models();
    if (request !== model_request) return;
    models = data.map(({ id }) => id);
    if (menu === "models") update_model_choices(query);
    redraw();
  }
  function connected_account(id) {
    return id === "openai" && models.some((name) => name.startsWith("chatgpt/"));
  }
  function display_model(id) {
    if (id.startsWith("free/") && id.endsWith(":free")) return `Free · ${id.slice(5, -5)}`;
    if (id.startsWith("account/")) return "Reconnect provider";
    return id.startsWith("chatgpt/") ? `ChatGPT · ${id.slice(8)}` : id;
  }
  function choose_model(id) {
    model = id;
    localStorage.setItem("hush.model", id);
  }

  function report(reason) {
    error = reason.message.replace(/^Error invoking remote method .*?Error: /, "");
    redraw();
  }
  async function connect() {
    if (!api) return;
    try {
      const result = await api.status();
      status = result.state;
      if (status === "ready") {
        if (notice.startsWith("Gateway:")) notice = "";
        if (spend) load_spend(spend);
        await workspace_ready;
        const pending = await api.pendingSessions();
        for (const { entry, started, project, transient } of pending) {
          const task = {
            entry,
            started,
            project,
            transient,
            key: `hush.sessions:${project || ""}`,
          };
          runs.set(entry.id, task);
          if (session?.id === entry.id) clear_session();
          if (viewing?.id === entry.id) {
            viewing = entry;
            transcript?.update(entry);
          }
          void execute_turn(task);
        }
        if (pending.length) {
          update_rows();
          tray_status();
          redraw();
        }
        await refresh_models();
      } else if (status === "failed") throw new Error(result.error);
      else setTimeout(connect, 800);
      redraw();
    } catch (reason) {
      report(reason);
    }
  }
  const workspace_ready = api
    ?.workspace()
    .then((value) => {
      workspace = value;
      load_history();
      if (!workspace.path && workspace.projects.length)
        notice = "Last project unavailable. Choose another folder.";
      redraw();
    })
    .catch(report);
  connect();
  focus("prompt");

  function open(next = "", models_updated = false) {
    // The workbench can register a folder without switching the chat.
    if (next === "projects" && api?.workspace) {
      api
        .workspace()
        .then((updated) => {
          workspace.projects = updated.projects;
          redraw();
        })
        .catch(report);
    }
    files.close();
    if (menu === "account" && saving) api.stop().catch(report);
    if (["add", "connect"].includes(menu)) set_value("key", "");
    spend =
      next === "spend"
        ? { from_settings: menu === "settings", offset: 0, rows: null, total: null }
        : null;
    if (transcript) {
      transcript.element.remove();
      transcript = null;
    }
    if (next !== "session") viewing = null;
    menu = next;
    if (next !== "branches") branch_list = null;
    page = 0;
    notice = "";
    if (status !== "failed") error = "";
    if (next === "limits") {
      for (const [key, value] of Object.entries(limits)) {
        initial["limit_" + key] = String(value);
        set_value("limit_" + key, String(value));
      }
    }
    if (next === "projects") project_scroll.offset = 0;
    else if (next === "models") {
      if (!models_updated && status === "ready" && connected_account("openai"))
        refresh_models().catch(report);
      update_model_choices("");
      model_scroll.offset = model ? Math.max(0, models.indexOf(model) - 1) * model_row : 0;
      set_value("search", "");
      focus("search");
    } else if (next === "connect") focus("key");
    else if (next === "add") focus("alias");
    else if (!next) focus("prompt");
    if (spend && status === "ready") load_spend(spend);
    redraw();
  }

  async function load_subscription(panel) {
    const connected = connected_account("openai");
    if (connected) panel.subscription = { message: "Loading ChatGPT usage…" };
    try {
      panel.subscription = await api.subscriptionUsage();
      if (connected && !panel.subscription)
        panel.subscription = { message: "Reconnect ChatGPT to see usage" };
    } catch {
      panel.subscription = { message: "ChatGPT usage unavailable" };
    }
    if (panel === spend) redraw();
  }

  async function load_spend(panel) {
    void load_subscription(panel);
    try {
      const rows = await api.spend();
      if (panel !== spend) return;
      const total = {
        total_spend: 0,
        api_estimate: 0,
        requests: 0,
        input_tokens: 0,
        output_tokens: 0,
        priced: 0,
      };
      for (const row of rows) {
        total.total_spend += row.total_spend;
        total.requests += row.requests;
        total.input_tokens += row.input_tokens;
        total.output_tokens += row.output_tokens;
        if (row.api_estimate !== null) {
          total.api_estimate += row.api_estimate;
          total.priced++;
        }
      }
      panel.total = total;
      panel.rows = rows;
      redraw();
    } catch (reason) {
      if (panel === spend) report(reason);
    }
  }

  function clear_session() {
    session = null;
    composer_revision++;
  }
  function reset() {
    clear_session();
    close_attachments(attachments);
    attachments = [];
    error = "";
    set_value("prompt", "");
    open();
  }
  async function folder(path) {
    if (choosing_project) return;
    if (!api) {
      notice = "Open Hush on desktop to add a project.";
      return;
    }
    choosing_project = true;
    try {
      const selected = await (path ? api.selectProject(path) : api.openFolder());
      if (selected) {
        const changed = selected.path !== workspace.path;
        workspace = selected;
        if (changed) {
          load_history();
          reset();
        } else open();
      }
    } catch (reason) {
      report(reason);
    } finally {
      choosing_project = false;
      redraw();
    }
  }
  async function show_branches() {
    const list = { offset: 0, entries: [], loading: true, creating: false, deleting: null };
    branch_list = list;
    open("branches");
    try {
      const result = await api.branches(workspace.path);
      if (branch_list !== list) return;
      workspace = { ...workspace, branch: result.branch };
      const trees = new Map(result.worktrees.map((tree) => [tree.branch, tree]));
      const worktrees = [];
      const locals = [];
      for (const name of result.branches) {
        const tree = trees.get(name);
        const kind = tree?.experiment
          ? `Experiment · ${tree.experiment.source}`
          : tree
            ? "Worktree"
            : name === result.primary_branch
              ? "Primary checkout"
              : "Local branch";
        const detail = tree ? `${kind} · ${tree.directory.split(/[\\/]/).pop()}` : kind;
        const entry = {
          name,
          remote: null,
          tree,
          primary: name === result.primary_branch,
          detail: name === result.branch ? `Current · ${detail}` : detail,
          tooltip: tree ? `${name} • ${tree.directory}` : name,
        };
        if (name === result.branch) list.entries.push(entry);
        else if (tree) worktrees.push(entry);
        else locals.push(entry);
      }
      list.entries = list.entries.concat(worktrees, locals);
      notice = "Checking remotes…";
      redraw();
      const groups = await api.branches(workspace.path, true);
      if (branch_list !== list) return;
      list.loading = false;
      const unavailable = [];
      for (const { remote, names, cached } of groups) {
        if (cached) unavailable.push(remote);
        for (const name of names) {
          list.entries.push({
            name,
            remote,
            detail: `Remote · ${remote}`,
            tooltip: `${remote}/${name}`,
          });
        }
      }
      if (!choosing_project)
        notice = unavailable.length ? `Cached refs only: ${unavailable.join(", ")}` : "";
      redraw();
    } catch (reason) {
      if (branch_list === list) {
        list.loading = false;
        if (!choosing_project) notice = "";
        report(reason);
      }
    }
  }

  async function select_branch(choice) {
    if (choosing_project) return;
    choosing_project = true;
    error = "";
    files.close();
    notice = choice.action === "experiment" ? "Updating experiment…" : "Switching branch…";
    if (choice.action === "pull") notice = `Pulling into ${choice.branch}…`;
    if (choice.action === "remove_branch") notice = "Deleting branch…";
    if (choice.action === "remove_worktree")
      notice = branch_list?.deleting?.tree?.experiment
        ? "Closing experiment…"
        : "Deleting worktree…";
    redraw();
    try {
      const selected = await api.selectBranch(workspace.path, choice);
      const changed = selected.path !== workspace.path;
      workspace = selected;
      if (changed) {
        clear_session();
        load_history();
      }
      open();
      notice =
        selected.warning || (choice.action === "pull" ? `${choice.branch} is up to date.` : "");
    } catch (reason) {
      notice = "";
      report(reason);
    } finally {
      choosing_project = false;
      redraw();
    }
  }

  function desktop_required() {
    notice = "Open Hush with npm run devtop to use the local gateway.";
    redraw();
  }
  async function pick_file() {
    try {
      if (api) {
        const files = await api.openAttachment();
        await attach(files.map((file) => new File([file.bytes], file.name, { type: file.type })));
      } else if (window.showOpenFilePicker) {
        const handles = await window.showOpenFilePicker({ multiple: true });
        await attach(await Promise.all(handles.map((handle) => handle.getFile())));
      } else {
        notice = "Drop or paste a file to attach it.";
        redraw();
      }
    } catch (reason) {
      if (reason.name !== "AbortError") report(reason);
    }
  }
  function close_attachments(items) {
    for (const item of items) item.image?.close();
  }
  async function attach(files) {
    if (!files.length || menu || choosing_project) return;
    const draft = attachments;
    const batch = [];
    loading_attachments++;
    try {
      for (const file of files) batch.push(await read_attachment(file));
      if (draft !== attachments) {
        close_attachments(batch);
        return;
      }
      attachments.push(...batch);
      attachment_page = Infinity;
      notice = error = "";
      if (!menu) focus("prompt");
    } catch (reason) {
      close_attachments(batch);
      if (draft === attachments) report(reason);
    } finally {
      loading_attachments--;
      redraw();
    }
  }
  async function read_attachment(file) {
    if (file.size > 5 * 1024 * 1024) throw new Error(`${file.name} exceeds 5 MB.`);
    const item = { name: file.name };
    if (["image/png", "image/jpeg", "image/webp"].includes(file.type)) {
      const reader = new FileReader();
      item.url = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      item.image = await createImageBitmap(file, { resizeWidth: 62, resizeHeight: 40 });
    } else {
      item.text = await file.text();
      if (item.text.includes("\0"))
        throw new Error("Choose a text file or a PNG, JPEG or WebP image.");
    }
    return item;
  }
  async function save_provider() {
    if (saving) return;
    const key = controls.key.value.trim();
    error = "";
    if (!key) {
      notice = "Enter your API key.";
      redraw();
      return;
    }
    const selected = provider;
    saving = true;
    notice = "Discovering models…";
    redraw();
    try {
      if (status !== "ready") {
        const current = await api.status();
        if (current.state !== "ready") {
          notice = current.error || `Gateway: ${current.state}`;
          return;
        }
      }
      const ids = await api.registerProvider(selected, key);
      await refresh_models();
      if (menu === "connect" && provider === selected) {
        open("models", true);
        update_model_choices(`${selected}/`);
        model_scroll.offset = 0;
        notice = `${ids.length} ${providers[selected]} models · Choose one`;
      }
    } catch (reason) {
      notice = "";
      report(reason);
    } finally {
      saving = false;
      redraw();
    }
  }
  async function configure_account(connect) {
    if (saving) return;
    device_code = "";
    error = "";
    notice = connect ? "Requesting a device code from LiteLLM…" : "Disconnecting…";
    saving = true;
    redraw();
    try {
      if (connect) await api.connectAccount("openai");
      else await api.disconnectAccount("openai");
      await refresh_models();
      if (!connect && model.startsWith("chatgpt/")) choose_model("");
      if (menu === "account") {
        saving = false;
        open("models", true);
        if (connect) {
          update_model_choices("chatgpt/");
          notice = "Choose a model included in your ChatGPT plan";
          model_scroll.offset = 0;
        }
      }
    } catch (reason) {
      if (menu !== "account") return;
      notice = "";
      if (/abort/i.test(reason.message)) notice = "Sign-in cancelled.";
      else report(reason);
    } finally {
      device_code = "";
      saving = false;
      redraw();
    }
  }
  async function save_model() {
    if (saving) return;
    if (status !== "ready") {
      notice = `Gateway: ${status}`;
      redraw();
      return;
    }
    const value = (id) => controls[id].value.trim();
    const name = value("alias"),
      provider = value("provider");
    if (!name || !provider) {
      notice = "Enter an alias and a provider/model.";
      redraw();
      return;
    }
    saving = true;
    try {
      await api.addModel({
        name,
        model: provider,
        apiKey: value("key") || undefined,
        apiBase: value("base") || undefined,
      });
      for (const id of ["key", "base", "alias", "provider"]) set_value(id, "");
      if (!models.includes(name)) models.push(name);
      choose_model(name);
      error = "";
      open();
    } catch (reason) {
      report(reason);
    } finally {
      saving = false;
      redraw();
    }
  }
  async function name_session(key, id, text, active_model) {
    const title = await api.sessionTitle({
      model: active_model,
      free_models: models.filter((name) => name.startsWith("free/")),
      text,
    });
    const sessions =
      key === history_key() ? history : JSON.parse(localStorage.getItem(key) || "[]");
    const entry = sessions.find((item) => item.id === id);
    if (!entry) return;
    entry.title = title;
    redraw();
    localStorage.setItem(key, JSON.stringify(sessions));
  }

  function save_turn({ key, entry, transient }, reply, result) {
    const turn = entry.turns.at(-1);
    Object.assign(turn, {
      running: false,
      reply,
      turn_usage: result?.turn_usage ?? turn.turn_usage,
      completed_at: Date.now(),
      summary: result?.summary,
      summary_error: result?.summary_error,
      interrupted: !result,
    });
    publish_turn(entry);
    if (transient) {
      if (viewing === entry) open();
      return;
    }
    const current = key === history_key();
    const saved = current ? history : JSON.parse(localStorage.getItem(key) || "[]");
    const previous = saved.find((item) => item.id === entry.id);
    if (previous?.title) entry.title = previous.title;
    const sessions = [entry, ...saved.filter((item) => item.id !== entry.id)].slice(0, 30);
    if (current) history = sessions;
    try {
      localStorage.setItem(key, JSON.stringify(sessions));
      api.savedSession(entry.id).catch(report);
    } catch {
      notice = "History could not be saved on this device.";
    }
    if (
      entry.turns.length === 1 &&
      turn.task?.status !== "blocked" &&
      !turn.task?.limits?.usd &&
      !turn.task?.limits?.tokens
    )
      name_session(key, entry.id, turn.text, entry.model).catch((error) =>
        console.warn("Could not name session:", error)
      );
  }

  function archive(entry) {
    const remaining = history.filter((item) => item !== entry);
    try {
      localStorage.setItem(history_key(), JSON.stringify(remaining));
    } catch {
      notice = "Session could not be archived on this device.";
      return;
    }
    history = remaining;
    update_rows();
    if (entry === session) clear_session();
    open();
  }

  function resume(entry, destination = "session") {
    if (destination === "session") viewing = entry;
    if (!runs.has(entry.id) && entry !== session) {
      session = entry;
      composer_revision++;
      model = entry.model;
    }
    open(destination);
  }

  async function run(action = null) {
    if ((menu && menu !== "details") || choosing_project) return;
    if (loading_attachments) {
      notice = "Wait for attachments to finish loading.";
      redraw();
      return;
    }
    const details = action?.ask ? controls.details.value.trim() : "";
    if (action?.ask && !details) {
      notice = "Enter additional info first.";
      focus("details");
      return;
    }
    const text = action
      ? `Run ${action.name}${details ? `\n\n${details}` : ""}`
      : prompt().value.trim();
    if (!text) {
      focus("prompt");
      return;
    }
    if (!api) return desktop_required();
    if (status !== "ready") {
      notice = `Gateway: ${status}`;
      redraw();
      return;
    }
    if (!models.length) return open("providers");
    if (model && !models.includes(model)) {
      open("models");
      notice = "Select a model. Your last route is unavailable.";
      return;
    }
    if (action) {
      if (action.project && action.project !== workspace.folder) {
        if (prompt().value || attachments.length) {
          notice = "Clear your draft before switching projects.";
          redraw();
          return;
        }
        choosing_project = true;
        try {
          workspace = await api.selectProject(action.project);
          load_history();
        } catch (reason) {
          report(reason);
          return;
        } finally {
          choosing_project = false;
        }
      }
      clear_session();
      open();
    }
    const submitted_attachments = action ? [] : attachments;
    let content = text;
    const images = [];
    for (const item of submitted_attachments) {
      if (item.url) images.push({ type: "image_url", image_url: { url: item.url } });
      else content += `\n\n${item.name}:\n${item.text}`;
    }
    if (images.length) content = [{ type: "text", text: content }, ...images];
    const project = workspace.path;
    const previous = session;
    const system = action?.prompt || previous?.system;
    const messages = [];
    if (system) messages.push({ role: "system", content: system });
    for (const turn of previous?.turns ?? []) {
      messages.push({ role: "user", content: turn.text });
      for (const step of turn.steps ?? []) {
        if (step.state === "question") messages.push({ role: "assistant", content: step.label });
        if (step.state === "answer") messages.push({ role: "user", content: step.label });
      }
      messages.push({ role: "assistant", content: turn.reply });
    }
    messages.push({ role: "user", content });
    const steps = [];
    const turn = { text, steps, running: true };
    const entry = {
      id: previous?.id ?? crypto.randomUUID(),
      title: previous?.title,
      model: model || models[0],
      system,
      turns: [...(previous?.turns ?? []), turn],
    };
    const task = {
      key: history_key(),
      entry,
      project,
      transient: action?.transient,
      started: Date.now(),
    };
    runs.set(entry.id, task);
    publish_turn(entry);
    update_rows();
    session_scroll.offset = 0;
    clear_session();
    const revision = composer_revision;
    tray_status();
    error = notice = "";
    if (!action) {
      set_value("prompt", "");
      attachments = [];
    }
    redraw();
    const request = {
      entry,
      transient: task.transient,
      limits: project ? limits : undefined,
      started: task.started,
      run_id: entry.id,
      model: entry.model,
      messages,
      summary: task.transient
        ? undefined
        : {
            text,
            previous: previous?.turns.at(-1)?.summary,
            last_completed: previous?.turns.at(-1)?.completed_at,
          },
    };
    return execute_turn(task, request, { action, previous, revision, submitted_attachments });
  }

  async function execute_turn(task, request, draft = {}) {
    const { entry, project } = task;
    const turn = entry.turns.at(-1);
    const { text, steps } = turn;
    const { action, previous, revision, submitted_attachments = [] } = draft;
    let completed = false;
    try {
      const result = !request
        ? await api.resumeSession(entry.id)
        : project
          ? await api.agent({ ...request, project })
          : await api.chat(request);
      if (result === null) return;
      if (result.paused) {
        status = "failed";
        error =
          result.paused + (task.transient ? "" : " Relaunch Hush to resume from the checkpoint.");
        turn.running = false;
        turn.error = error;
        publish_turn(entry);
        redraw();
        return;
      }
      if (result.stopped && turn.reply) {
        save_turn(task, turn.reply, { summary_error: "Summary stopped by you." });
        return;
      }
      if (result.stopped) throw new DOMException("Stopped by you.", "AbortError");
      if (result.interruption) {
        turn.turn_usage = result.turn_usage;
        throw new Error(result.interruption);
      }
      const reply = result.choices[0].message.content;
      if (typeof reply !== "string") throw new Error("No text returned by the model.");
      save_turn(task, reply, result);
      completed = true;
    } catch (reason) {
      const message = reason.message.replace(
        /^Error invoking remote method .*?(?:Error|AbortError): /,
        ""
      );
      const stopped = reason.name === "AbortError";
      if (turn.task) {
        turn.task.status = stopped ? "cancelled" : "failed";
        if (turn.task.question) steps.push({ state: "question", label: turn.task.question });
        delete turn.task.question;
        delete turn.task.question_id;
      }
      const last_action = steps.findLast(
        (step) => !["status", "response", "question", "answer"].includes(step.state)
      );
      if (
        last_action ||
        !request ||
        turn.reply ||
        steps.some((step) => step.state === "question") ||
        turn.task?.milestones
      ) {
        if (steps.at(-1)?.state === "running") steps.at(-1).state = "interrupted";
        const warning = `${message.replace(/\.$/, "")}. Changes may remain.`;
        const reply = last_action
          ? `${warning}${task.transient ? "" : " Open the full session before continuing."}\nLast action: ${last_action.label}`
          : message;
        save_turn(task, reply);
        if (task.transient) {
          if (project === workspace.path && !menu) notice = warning;
          else console.warn(warning);
        }
      } else {
        turn.running = false;
        turn.error = message;
        if (!task.transient && !stopped) api.savedSession(entry.id).catch(report);
        publish_turn(entry);
        if (viewing === entry) open();
        if (project === workspace.path && !menu) {
          if (
            !action &&
            revision === composer_revision &&
            !prompt().value &&
            !attachments.length &&
            !loading_attachments &&
            !choosing_project
          ) {
            attachments = submitted_attachments;
            session = previous;
            set_value("prompt", text);
          }
          if (!stopped) report(reason);
          else notice = message;
        } else if (!stopped) console.warn("Session failed:", reason);
      }
    } finally {
      if (submitted_attachments !== attachments) close_attachments(submitted_attachments);
      runs.delete(entry.id);
      update_rows();
      const outcome = turn.task?.status;
      tray_status(
        completed || outcome === "failed",
        outcome === "completed" || outcome === "blocked" || outcome === "failed"
          ? outcome
          : undefined
      );
      redraw();
    }
    if (completed && turn.task?.status !== "blocked") {
      play_ready_chime().catch((error) => console.warn("Could not play session chime:", error));
    }
    if (steps.length && workspace.path === project) {
      const selected = workspace;
      api
        .workspace()
        .then((updated) => {
          if (workspace === selected && updated.path === project) {
            workspace.branch = updated.branch;
            redraw();
          }
        })
        .catch(report);
    }
    redraw();
  }

  function header(w) {
    const show_build = !choosing_project && workspace.folder && build_model();
    const show_atlas = !choosing_project && workspace.path && api?.openAtlas;
    const interactive = !choosing_project;
    const right = w - 12 - (show_build ? 36 : 0) - (show_atlas ? 36 : 0);
    const expanded = menu === "projects";
    const max_name = workspace.branch ? Math.min(184, (right - 136) / 2) : right - 72;
    const width = label(workspace.name, 40, 25, 14, expanded ? mint : white, 600, max_name);
    const project_end = 68 + width;
    if (interactive) {
      const hovered = button("Projects", 10, 8, project_end - 10, 34, () =>
        open(expanded ? "" : "projects")
      );
      icon(expanded ? "up" : "down", project_end - 14, 25, 12, expanded || hovered ? mint : muted);
      if (hovered) widgets.tooltip(workspace.name);
    }
    icon("folder", 24, 25, 17, mint);

    const branch = project_end + 14;
    if (workspace.branch && right - branch >= 70) {
      const showing = menu === "branches";
      const color = showing ? mint : muted;
      box(project_end + 7, 18, 1, 14, line, null, 0);
      const size = label(
        workspace.branch,
        branch + 27,
        25,
        12,
        color,
        450,
        right - branch - 54,
        true
      );
      icon("branch", branch + 13, 25, 15, color);
      if (interactive) {
        const hovered = button(
          "Branches",
          branch,
          8,
          size + 54,
          34,
          showing ? () => open() : show_branches
        );
        icon(showing ? "up" : "down", branch + size + 40, 25, 12, hovered ? mint : color);
        if (hovered) widgets.tooltip(workspace.branch);
      }
    }
    if (show_atlas) {
      const hovered = button("Atlas", right + 2, 8, 34, 34, () =>
        api.openAtlas(workspace.path).catch(report)
      );
      icon("layers", right + 19, 25, 18, hovered ? white : muted);
      if (hovered) widgets.tooltip("Atlas · Spatial IDE");
    }
    if (show_build) builds.launcher(workspace, w - 46);
  }

  function workbench_button(x, y) {
    if (!api?.openWorkbench || choosing_project) return;
    const hovered = button("Workbench", x, y, 34, 34, () => {
      if (menu) open();
      api.openWorkbench(model).catch(report);
    });
    icon("terminal", x + 17, y + 17, 19, hovered ? white : mint);
    if (hovered) widgets.tooltip("Workbench");
  }

  function draw_footer(w, top) {
    box(12, top, w - 24, 1, line, null, 0);
    workbench_button(12, top + 5);
    button(
      "Model usage",
      w - 79,
      top + 5,
      34,
      34,
      () => open(spend ? "" : "spend"),
      spend ? "#2c3846" : null
    );
    icon("chart", w - 62, top + 22, 19, spend ? "#91baff" : muted);
    button("Settings", w - 43, top + 5, 34, 34, () => open("settings"));
    icon("gear", w - 26, top + 22, 19, muted);
  }

  function draw_sessions(w, top, height) {
    widgets.section_header(
      "Sessions",
      "history",
      top,
      session ? w - 108 : w - 12,
      sessions_expanded,
      () => {
        sessions_expanded = !sessions_expanded;
      }
    );
    if (session) {
      button("New chat", w - 108, top + 5, 96, 32, reset);
      icon("add", w - 92, top + 21, 15, mint);
      label("New chat", w - 79, top + 21, 13, mint, 550);
    }
    if (!sessions_expanded || height < 84) return;
    if (!rows.length) {
      label("No sessions yet", 0, top + (height + 32) / 2, 14, muted, 450, w, false, "center");
      return;
    }
    let tooltip = "";
    let tooltip_y = 0;
    const actions_x = w - 82;
    scroll_list(
      session_scroll,
      top + 40,
      height - 48,
      rows.length,
      36,
      (index, y, start, visible) => {
        const entry = rows[index];
        const title = entry.title || entry.turns[0].text;
        if (runs.has(entry.id)) {
          button("View activity", 12, start, w - 30, visible, () => resume(entry), "#203933");
          label(title, 25, y + 18, 14, mint, 500, w - 145);
          const state = entry.turns.at(-1).task?.status;
          label(
            state === "waiting_for_user"
              ? "Needs input"
              : state === "verifying"
                ? "Verifying…"
                : "Working…",
            w - 130,
            y + 18,
            12,
            mint,
            500,
            98,
            false,
            "right"
          );
          return;
        }
        const selected = entry === session;
        const count = entry.turns.length;
        const fill = selected ? "#203933" : null;
        button(title, 12, start, actions_x - 12, visible, () => resume(entry), fill);
        const follow = button("Follow Up", actions_x, start, 32, visible, () => resume(entry, ""));
        const remove = button("Archive", actions_x + 32, start, 32, visible, () => archive(entry));
        const center_y = top + 40 + y + 18;
        icon("reply", actions_x + 16, center_y, 17, follow ? mint : muted);
        icon("archive", actions_x + 48, center_y, 17, remove ? white : muted);
        if (follow || remove) {
          tooltip = follow ? "Follow Up" : "Archive";
          tooltip_y = top + 40 + start - 30;
        }
        label(title, 25, y + 18, 14, selected ? mint : white, 500, actions_x - 115);
        label(
          entry.turns.at(-1).task?.status === "blocked"
            ? "Blocked"
            : count === 1
              ? "1 turn"
              : `${count} turns`,
          actions_x - 82,
          y + 18,
          12,
          selected ? mint : muted,
          450,
          68,
          false,
          "right"
        );
      }
    );
    if (tooltip) {
      box(w - 104, tooltip_y, 86, 26, surface, line, 6);
      label(tooltip, w - 104, tooltip_y + 13, 12, white, 500, 86, false, "center");
    }
  }

  async function review_experiment(branch, against) {
    if (choosing_project) return;
    choosing_project = true;
    notice = "Comparing changes…";
    error = "";
    redraw();
    try {
      const review = await api.selectBranch(workspace.path, {
        action: "experiment",
        request: { action: "review", branch, against },
      });
      const lines = [];
      for (const line of review.diff.split("\n")) {
        const text = line.replaceAll("\t", "    ");
        const color = line.startsWith("+")
          ? mint
          : line.startsWith("-")
            ? "#ffada6"
            : line.startsWith("@@")
              ? "#a3ceff"
              : white;
        for (let i = 0; i < Math.max(1, text.length); i += 60)
          lines.push({ text: text.slice(i, i + 60), color });
      }
      branch_list.review = { ...review, branch, lines, offset: 0 };
    } catch (reason) {
      report(reason);
    } finally {
      notice = "";
      choosing_project = false;
      redraw();
    }
  }

  function create_branch() {
    const name = controls.new_branch?.value.trim();
    if (!name) {
      error =
        branch_list.creating === "experiment"
          ? "Enter an experiment name."
          : "Enter a branch name.";
      redraw();
      return;
    }
    if (branch_list.creating === "experiment")
      select_branch({ action: "experiment", request: { action: "start", name } });
    else select_branch({ action: "create", name });
  }

  const switcher_top = 98;

  function switcher_heading(w, title, count, bottom) {
    const width = label(title, 26, 70, 16, white, 650, w - 102);
    const badge = 22 + String(count).length * 7;
    box(36 + width, 60, badge, 20, line, null, 10);
    label(String(count), 36 + width, 70, 11, white, 550, badge, false, "center");
    box(24, switcher_top - 6, w - 48, 1, line, null, 0);
    box(24, bottom - 56, w - 48, 1, line, null, 0);
  }

  function switcher_action(title, x, y, width, action, symbol = "add") {
    const color = mint;
    const fill = "#203933";
    const border = "#365953";
    if (choosing_project) box(x, y, width, 36, fill, border, 8);
    else button(title, x, y, width, 36, action, fill, border, 8);
    icon(symbol, x + 19, y + 18, 17, color);
    label(title, x + 36, y + 18, 13, color, 600, width - 44);
  }

  function switcher_icon(symbol, center, selected, color) {
    box(26, center - 15, 30, 30, selected ? "#30564b" : "#303c4c", null, 9);
    icon(symbol, 41, switcher_top + center, 17, selected ? mint : color);
    if (selected) {
      box(46, center + 4, 14, 14, mint, null, 7);
      icon("check", 53, switcher_top + center + 11, 10, ink, 3);
    }
  }

  function draw_experiment(w, bottom, review) {
    const { branch, points, from, head, tree, staged, accepted, base, source, confirm } = review;
    const point = points.find((item) => item.id === from);
    const status = accepted
      ? "Accepted"
      : !review.can_accept
        ? "Source moved"
        : review.dirty
          ? "Local changes"
          : "Saved";
    function action(title, x, y, width, callback, primary = false) {
      if (!choosing_project)
        button(title, x, y, width, 32, callback, primary ? "#203933" : "#2c3846");
      label(title, x, y + 16, 13, primary ? mint : white, 550, width, false, "center");
    }
    label(review.name, 24, 70, 16, white, 650, w - 150);
    action("Branches", w - 116, 54, 92, () => {
      branch_list.review = null;
      error = "";
    });
    label(`${source} · ${base.slice(0, 8)}  /  ${status}`, 24, 105, 13, muted, 500, w - 48);
    const run = (action) =>
      select_branch({
        action: "experiment",
        request: { action, branch, against: from, head, tree, staged, accepted },
      });
    if (confirm) {
      const message = {
        restore: `Restore the experiment to ${from.slice(0, 8)}?`,
        accept: `Commit the reviewed snapshot to ${source}?`,
        undo: `Undo acceptance on ${source}?`,
        checkpoint: "Save all staged, local and new files?",
      }[confirm];
      label(message, 24, 158, 15, white, 600, w - 48);
      label(
        confirm === "undo"
          ? "Adds a reversing commit. The experiment stays intact."
          : "Changes are checkpointed first. Ignored files stay local.",
        24,
        190,
        13,
        muted,
        500,
        w - 48
      );
      action("Cancel", 24, 230, 120, () => {
        review.confirm = null;
        error = "";
      });
      action("Confirm", w - 144, 230, 120, () => run(confirm), true);
      return;
    }
    if (review.history) {
      action("Back to diff", 24, 126, 120, () => {
        review.history = false;
        review.offset = 0;
      });
      label("Choose a checkpoint or experiment", 158, 142, 13, muted);
      scroll_list(review, 172, bottom - 186, points.length, 42, (index, y, start, visible) => {
        const item = points[index];
        if (!choosing_project)
          button(item.id, 20, start, w - 40, visible, () => review_experiment(branch, item.id));
        label(item.peer ? "Experiment" : item.id.slice(0, 8), 26, y + 21, 13, mint, 500, 80, true);
        label(item.name, 112, y + 21, 13, white, 500, w - 140);
      });
      return;
    }
    action("Checkpoints", 24, 126, 112, () => {
      review.history = true;
      review.offset = 0;
    });
    label(
      point.peer ? `vs ${point.name} (live)` : `vs ${from.slice(0, 8)} · ${point.name}`,
      146,
      142,
      12,
      muted,
      500,
      w - 266
    );
    action("Refresh", w - 110, 126, 86, () => review_experiment(branch, from));
    box(20, 170, w - 40, bottom - 236, inset, line, 8);
    if (!review.diff) label("No differences", 30, 196, 13, muted);
    else
      scroll_list(review, 178, bottom - 252, review.lines.length, 18, (index, y) => {
        const item = review.lines[index];
        label(item.text, 28, y + 9, 12, item.color, 450, w - 56, true);
      });
    const y = bottom - 51;
    action("Open", 24, y, 84, () => select_branch({ action: "switch", branch }));
    if (point.peer) {
      action("Compare to start", w - 186, y, 162, () => review_experiment(branch), true);
      return;
    }
    if (review.dirty) action("Checkpoint", 116, y, 114, () => (review.confirm = "checkpoint"));
    if (review.diff) action("Roll back", 238, y, 104, () => (review.confirm = "restore"));
    if (accepted) action("Undo accept", w - 152, y, 128, () => (review.confirm = "undo"), true);
    else if (review.can_accept && from === base && review.diff)
      action("Accept", w - 152, y, 128, () => (review.confirm = "accept"), true);
  }

  function draw_branches(w, h) {
    header(w);
    const list = branch_list;
    const { entries, loading, creating } = list;
    const bottom = h - (notice || error ? 36 : 10);
    box(10, 46, w - 20, bottom - 46, surface, line, 11);
    function branch_action(title, x, action) {
      if (!choosing_project) button(title, x, 54, 120, 32, action, "#203933");
      label(title, x, 70, 13, mint, 550, 120, false, "center");
    }
    if (list.review) return draw_experiment(w, bottom, list.review);
    const deleting = list.deleting;
    if (deleting) {
      const { tree, name } = deleting;
      const title = tree?.experiment
        ? "Close experiment"
        : tree
          ? "Delete worktree"
          : "Delete branch";
      label(`${title}?`, 26, 70, 15, white, 600);
      branch_action("Cancel", w - 143, () => {
        list.deleting = null;
        error = "";
      });
      label(tree ? tree.directory : name, 26, 110, 13, white, 500, w - 52, true);
      label(
        tree
          ? "This removes the entire checkout, including ignored files."
          : "Only the local branch is deleted. Remotes are unchanged.",
        26,
        140,
        13,
        muted,
        450,
        w - 52
      );
      const detail = tree?.experiment
        ? "Keeps the branch but ends experiment review and undo."
        : !tree
          ? "Git will refuse to delete an unmerged branch."
          : tree.managed
            ? `Also delete if merged: ${name}`
            : `Branch kept: ${name}`;
      label(detail, 26, 164, 13, muted, 450, w - 52);
      if (!choosing_project)
        button(
          title,
          24,
          190,
          138,
          34,
          () =>
            select_branch({
              action: tree ? "remove_worktree" : "remove_branch",
              branch: name,
              target: tree?.path,
            }),
          "#492b2b"
        );
      label(title, 24, 207, 13, "#ffada6", 550, 138, false, "center");
      return;
    }
    if (creating) {
      const experiment = creating === "experiment";
      label(experiment ? "New experiment" : "New branch", 26, 70, 15, white, 600);
      branch_action("Cancel", w - 143, () => {
        list.creating = false;
        error = "";
      });
      label(
        experiment
          ? `From ${workspace.branch} HEAD · local edits stay behind`
          : `From ${workspace.branch}`,
        26,
        109,
        13,
        muted,
        500,
        w - 52
      );
      field(
        "new_branch",
        experiment ? "Experiment name" : "New branch name",
        23,
        130,
        w - 142,
        36,
        14,
        "text",
        choosing_project
      );
      if (!choosing_project) button("Create", w - 111, 130, 88, 36, create_branch, "#203933");
      label("Create", w - 111, 148, 13, mint, 550, 88, false, "center");
      return;
    }
    switcher_heading(w, "Branches & experiments", entries.length, bottom);
    const action_width = (w - 52) / 2;
    switcher_action("Branch", 22, bottom - 46, action_width, () => {
      list.creating = true;
      error = "";
      set_value("new_branch", "");
      focus("new_branch");
    });
    switcher_action("Experiment", 30 + action_width, bottom - 46, action_width, () => {
      list.creating = "experiment";
      error = "";
      set_value("new_branch", "");
      focus("new_branch");
    });
    const height = bottom - 62 - switcher_top;
    if (!entries.length) {
      label(
        loading ? "Loading branches…" : "No branches found",
        0,
        switcher_top + height / 2,
        14,
        muted,
        450,
        w,
        false,
        "center"
      );
      return;
    }
    const pull_x = w - 96;
    const delete_x = w - 58;
    scroll_list(list, switcher_top, height, entries.length, 54, (index, y, start, visible) => {
      const entry = entries[index];
      const selected = !entry.remote && entry.name === workspace.branch;
      const removable = entry.tree
        ? entry.tree.path !== workspace.folder
        : !entry.remote && !entry.primary && !selected;
      const experiment = entry.tree?.experiment;
      const color = experiment ? mint : entry.tree ? "#f3c78d" : entry.remote ? "#a3ceff" : muted;
      const right = entry.remote ? w - 22 : pull_x - 6;
      const center = y + 27;
      if (selected) box(18, y + 2, w - 38, 50, "#203933", "#365953", 10);
      const hovered = button(
        entry.tooltip,
        18,
        start,
        right - 18,
        visible,
        () =>
          experiment
            ? review_experiment(entry.name)
            : select_branch({ action: "switch", branch: entry.name, remote: entry.remote }),
        null,
        null,
        10
      );
      if (hovered) widgets.tooltip(entry.tooltip);
      switcher_icon(entry.tree ? "layers" : "branch", center, selected, color);
      label(
        experiment?.name ?? entry.name,
        68,
        center - 9,
        14,
        selected ? mint : white,
        600,
        right - 78,
        true
      );
      label(entry.detail, 68, center + 10, 12, selected ? mint : color, 500, right - 78);
      if (entry.remote) return;

      const top = Math.max(start, center - 17);
      const size = Math.min(start + visible, center + 17) - top;
      if (size <= 0) return;
      box(pull_x - 5, center - 10, 1, 20, selected ? "#365953" : line, null, 0);
      const title = experiment
        ? "Open experiment"
        : entry.tree
          ? `Pull base branch into ${entry.name}`
          : `Pull ${entry.name}`;
      const pulling = button(title, pull_x, top, 34, size, () =>
        experiment
          ? select_branch({ action: "switch", branch: entry.name })
          : select_branch({ action: "pull", branch: entry.name, target: entry.tree?.path })
      );
      if (pulling) widgets.tooltip(title);
      icon(
        experiment ? "next" : "pull",
        pull_x + 17,
        switcher_top + center,
        17,
        pulling || selected ? mint : muted
      );
      if (removable) {
        const title = experiment
          ? "Close experiment"
          : entry.tree
            ? "Delete worktree"
            : "Delete branch";
        const deleting = button(title, delete_x, top, 34, size, () => {
          list.deleting = entry;
          error = "";
        });
        if (deleting) widgets.tooltip(title);
        icon("trash", delete_x + 17, switcher_top + center, 16, deleting ? "#ffada6" : muted);
      }
    });
  }

  function draw_projects(w, h) {
    header(w);
    const projects = workspace.projects;
    const bottom = h - (notice || error ? 36 : 10);
    box(10, 46, w - 20, bottom - 46, surface, line, 11);
    switcher_heading(w, "Projects", projects.length, bottom);
    const width = w - 44 - (api?.openWorkbench && !choosing_project ? 42 : 0);
    switcher_action(choosing_project ? "Opening…" : "Add project", 22, bottom - 46, width, () =>
      folder()
    );
    workbench_button(w - 56, bottom - 45);
    const height = bottom - 62 - switcher_top;
    if (!projects.length) {
      const center = switcher_top + height / 2;
      icon("folder", w / 2, center - 22, 30, mint);
      label("No saved projects yet", 0, center + 12, 15, white, 600, w, false, "center");
      label("Add a folder to get started.", 0, center + 34, 13, muted, 450, w, false, "center");
      return;
    }
    scroll_list(
      project_scroll,
      switcher_top,
      height,
      projects.length,
      56,
      (index, y, start, visible) => {
        const project = projects[index];
        const selected = project.path === workspace.folder;
        const hovered = button(
          project.name,
          18,
          start,
          w - 38,
          visible,
          () => folder(project.path),
          selected ? "#203933" : null,
          selected ? "#365953" : null,
          9
        );
        if (hovered) widgets.tooltip(project.path);
        switcher_icon("folder", y + 28, selected, "#a3ceff");
        label(project.name, 68, y + 18, 14, selected ? mint : white, 600, w - 134);
        label(project.path, 68, y + 38, 12, muted, 400, w - 134);
        if (hovered && !selected) icon("next", w - 39, switcher_top + y + 28, 15, white);
      }
    );
  }

  function primary(w, h, title, action, symbol = "enter") {
    const stop = symbol === "stop";
    button(title, w - 96, h - 45, 84, 34, action, stop ? surface : mint, stop ? line : null, 9);
    const color = stop ? white : ink;
    icon(symbol, w - 31, h - 28, 15, color, 2.3);
    label(title, w - 92, h - 28, 13, color, 650, 48, false, "center");
  }
  function draw_attachments(w, h) {
    const count = attachments.length;
    const available = w - 50;
    const paged = count * 136 > available;
    const width = available - (paged ? 100 : 0);
    const per_page = paged ? Math.max(1, Math.floor(width / 136)) : count;
    const pages = Math.ceil(count / per_page);
    attachment_page = Math.min(attachment_page, pages - 1);
    const start = attachment_page * per_page;
    const chip = Math.min(210, (width + 6) / per_page - 6);
    if (pages > 1) {
      if (attachment_page > 0) {
        button("Previous attachments", w - 125, h - 94, 30, 30, () => attachment_page--);
        icon("back", w - 110, h - 79, 14);
      }
      label(`${attachment_page + 1}/${pages}`, w - 75, h - 79, 12, muted, 450, 40, false, "center");
      if (attachment_page + 1 < pages) {
        button("Next attachments", w - 55, h - 94, 30, 30, () => attachment_page++);
        icon("next", w - 40, h - 79, 14);
      }
    }
    for (let i = start; i < Math.min(count, start + per_page); i++) {
      const attachment = attachments[i];
      const x = 25 + (i - start) * (chip + 6);
      button(
        `Remove ${attachment.name}`,
        x,
        h - 94,
        chip,
        30,
        () => {
          close_attachments(attachments.splice(i, 1));
          focus("prompt");
        },
        surface,
        line,
        7
      );
      if (attachment.image) {
        decorate((ctx) => {
          ctx.save();
          ctx.beginPath();
          ctx.roundRect(x + 5, h - 89, 31, 20, 4);
          ctx.clip();
          ctx.drawImage(attachment.image, x + 5, h - 89, 31, 20);
          ctx.restore();
        });
      }
      const offset = attachment.image ? 43 : 9;
      label(attachment.name, x + offset, h - 79, 13, white, 450, chip - offset - 26);
      icon("close", x + chip - 14, h - 79, 14, muted);
    }
  }
  function compose(w, h) {
    field(
      "prompt",
      session ? "Ask a follow-up…" : "What would you like to do?",
      25,
      61,
      w - 50,
      h - 122 - (attachments.length || notice || error ? 36 : 0),
      15,
      "multiline",
      choosing_project,
      files.change
    );
    if (attachments.length && !error && !notice) draw_attachments(w, h);
    if (choosing_project) return;
    button("Attach file", 12, h - 45, 34, 34, pick_file, surface, line, 9);
    icon("attach", 30, h - 28, 17, white);
    icon("layers", 72, h - 28, 16, muted);
    const width = label(
      display_model(model) || "Auto",
      87,
      h - 28,
      13,
      white,
      500,
      Math.min(240, w - 222)
    );
    button("Choose model", 54, h - 45, width + 62, 34, () => open("models"), "#ffffff06", line, 9);
    icon("down", 100 + width, h - 28, 13, muted);
    button("Send", w - 46, h - 45, 34, 34, run, mint, null, 9);
    icon("enter", w - 29, h - 28, 15, ink, 2.3);
  }
  function answer_task() {
    const question_id = viewing?.turns.at(-1).task?.question_id;
    if (!question_id) return;
    const text = controls[question_id]?.value.trim();
    if (!text) return focus(question_id);
    error = "";
    api
      .answerTask({ id: viewing.id, question_id, text })
      .then(() => set_value(question_id, ""))
      .catch(report);
  }
  function draw_session(w, h) {
    const entry = viewing;
    const task = runs.get(entry.id);
    const title = entry.title || entry.turns[0].text;
    button("Back to sessions", 10, 9, 34, 34, () => open());
    icon("back", 27, 26, 17, muted);
    label(title, 51, 26, 16, white, 600, w - 106);
    box(14, 51, w - 28, 1, line, null, 0);
    const popout = button("Open full session", w - 46, 9, 34, 34, () => {
      if (!api) return report(new Error("Open Hush on desktop to view the full session."));
      error = "";
      api.openSession(entry).catch(report);
    });
    icon("popout", w - 29, 26, 18, popout ? white : mint);
    if (popout) {
      box(w - 186, 13, 134, 26, surface, line, 6);
      label("Open full session", w - 186, 26, 12, white, 500, 134, false, "center");
    }
    const bottom = h - 57;
    if (!transcript) {
      transcript = create_transcript(true);
      document.body.append(transcript.element);
      transcript.update(entry);
    }
    transcript.element.classList.toggle("has-error", Boolean(error));
    if (error) label(error, 20, bottom - 20, 13, "#ffada6", 500, w - 40);
    box(14, bottom, w - 28, 1, line, null, 0);
    const question_id = entry.turns.at(-1).task?.question_id;
    if (task && question_id) {
      button("Stop", 12, h - 45, 56, 34, () => api.stop(entry.id).catch(report), surface, line, 9);
      label("Stop", 12, h - 28, 13, white, 550, 56, false, "center");
      field(question_id, "Your answer…", 76, h - 45, w - 180, 34, 14, "text");
      primary(w, h, "Send", answer_task);
      return;
    }
    if (task) {
      const elapsed = Math.floor((Date.now() - task.started) / 1000);
      icon("spinner", 28, h - 28, 16, mint, 2.5);
      label(
        `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`,
        46,
        h - 28,
        13,
        muted,
        450,
        55,
        true
      );
      const { turn_usage, task: progress } = entry.turns.at(-1);
      const request_count =
        progress?.limits && turn_usage ? `${turn_usage.requests} requests · ` : "";
      label(request_count + display_model(entry.model), 105, h - 28, 13, muted, 450, w - 220);
      primary(w, h, "Stop", () => api.stop(entry.id).catch(report), "stop");
      redraw();
      return;
    }
    const count = entry.turns.length;
    icon("layers", 28, h - 28, 18, mint);
    label(display_model(entry.model), 46, h - 37, 13, white, 550, w - 178);
    label(count === 1 ? "1 turn" : `${count} turns`, 46, h - 19, 12, muted, 450);
    button("Follow up", w - 119, h - 45, 105, 34, () => resume(entry, ""), mint, null, 9);
    label("Follow up", w - 119, h - 28, 13, ink, 650, 105, false, "center");
  }
  function draw_limits(w, h) {
    menu_header(w, "Task budgets", "settings");
    label(
      "Applies to new project tasks, including research and retries.",
      20,
      82,
      14,
      white,
      500,
      w - 40
    );
    const fields = [
      ["tokens", "Total tokens"],
      ["usd", "Estimated API cost (USD)"],
    ];
    for (const [index, [key, title]] of fields.entries()) {
      const y = 112 + index * 54;
      label(title, 20, y + 18, 14, white, 500, w - 200);
      field("limit_" + key, "0", w - 166, y, 146, 36, 14, "text");
    }
    label(
      "0 disables token or cost limits. Checked between requests;",
      20,
      242,
      13,
      muted,
      450,
      w - 40
    );
    label(
      "one request can exceed a limit. Missing usage or pricing",
      20,
      264,
      13,
      muted,
      450,
      w - 40
    );
    label(
      "stops metered tasks. Estimates are not subscription quotas.",
      20,
      286,
      13,
      muted,
      450,
      w - 40
    );
    primary(w, h, "Save", () => {
      try {
        const next = task_limits(
          Object.fromEntries(fields.map(([key]) => [key, Number(controls["limit_" + key].value)]))
        );
        localStorage.setItem("hush.taskLimits", JSON.stringify(next));
        limits = next;
        open("settings");
      } catch (reason) {
        report(reason);
      }
    });
  }
  const settings = [
    ["limits", "Task budgets", "Tokens and estimated cost per project task", "chart", mint],
    ["models", "Models", "Choose a model or connect a provider", "layers", mint],
    [
      "spend",
      "Model usage",
      "Costs, tokens and requests over the last 30 days",
      "chart",
      "#91baff",
    ],
    [
      "legacy",
      "Earlier unassigned chats",
      "Revisit chats saved outside a project",
      "history",
      "#ffad8c",
    ],
  ];

  function draw_settings(w, h) {
    menu_header(w, "Settings");
    const online = status === "ready";
    const badge_width = online ? 82 : 144;
    const badge_x = w - 54 - badge_width;
    const color = online ? mint : status === "failed" ? "#ffada6" : muted;
    box(badge_x, 15, badge_width, 24, online ? "#203933" : surface, null, 12);
    box(badge_x + 11, 24, 6, 6, color, null, 3);
    label(online ? "Ready" : status, badge_x + 24, 27, 12, color, 550, badge_width - 30);

    const count = legacy.length ? settings.length : settings.length - 1;
    const row = Math.min(86, Math.floor((h - 80 - (error ? 26 : 0)) / count));
    box(14, 66, w - 28, row * count, inset, line, 12);
    for (let i = 0; i < count; i++) {
      const [target, title, description, symbol, accent] = settings[i];
      const y = 66 + i * row;
      const center = y + row / 2;
      if (i) box(77, y, w - 109, 1, line, null, 0);
      const hovered = button(title, 16, y + 2, w - 32, row - 4, () => open(target), null, null, 10);
      box(29, center - 18, 36, 36, accent + "18", null, 10);
      icon(symbol, 47, center, 20, accent);
      label(title, 78, center - 10, 15, white, 600, w - 136);
      label(description, 78, center + 11, 13, muted, 450, w - 136);
      icon("next", w - 36, center, 15, hovered ? accent : muted);
    }
  }

  const dollars = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 5,
  });

  const counts = new Intl.NumberFormat("en-US");
  const compact_counts = new Intl.NumberFormat("en-US", {
    notation: "compact",
    maximumFractionDigits: 2,
  });

  function usage_counts(usage, w, y, summary) {
    const width = (w - 52) / 3;
    const format = w < 440 ? compact_counts : counts;
    const full = summary && w >= 440;
    const color = summary ? white : muted;
    const weight = summary ? 550 : 450;
    label(
      `${format.format(usage.requests)} ${usage.requests === 1 ? "request" : "requests"}`,
      26,
      y,
      12,
      color,
      weight,
      width
    );
    label(
      `${format.format(usage.input_tokens)} ${full ? "input tokens" : "in"}`,
      26 + width,
      y,
      12,
      color,
      weight,
      width,
      false,
      "center"
    );
    label(
      `${format.format(usage.output_tokens)} ${full ? "output tokens" : "out"}`,
      26 + width * 2,
      y,
      12,
      color,
      weight,
      width,
      false,
      "right"
    );
  }

  const reset_time = new Intl.DateTimeFormat(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  function draw_subscription(w, subscription) {
    if (!subscription) return 0;
    const { message, plan, windows = [], credits, limited } = subscription;
    const title = message || `ChatGPT${plan ? ` ${plan}` : ""} · Codex`;
    label(title, 22, 72, 14, message ? muted : white, 600, w - 160);
    button("ChatGPT usage", w - 136, 56, 122, 32, () => api.chatgptUsage().catch(report));
    label("View online ↗", w - 136, 72, 12, mint, 500, 114, false, "right");
    let y = 100;
    for (const { label: name, remaining, reset } of windows) {
      label(`${name} · ${Math.round(remaining)}% remaining`, 26, y, 12, white, 500, w / 2 - 26);
      if (reset && reset < 8640000000000) {
        label(
          `Resets ${reset_time.format(reset * 1000)}`,
          w / 2,
          y,
          12,
          muted,
          450,
          w / 2 - 26,
          false,
          "right"
        );
      }
      box(26, y + 13, w - 52, 5, line, null, 3);
      if (remaining > 0) box(26, y + 13, ((w - 52) * remaining) / 100, 5, mint, null, 3);
      y += 40;
    }
    if (!message && (limited || credits !== null || !windows.length)) {
      const details = [];
      if (limited) details.push("Limit reached");
      else if (!windows.length) details.push("Limits unavailable");
      if (credits !== null) details.push(`Credits: ${credits}`);
      label(details.join(" · "), 26, y, 12, limited ? white : muted, 500, w - 52);
      y += 26;
    }
    return y - 64;
  }

  function draw_spend(w, h) {
    const { from_settings, rows, total } = spend;
    if (from_settings) menu_header(w, "Model usage", "settings");
    else header(w);

    const top = draw_subscription(w, spend.subscription);
    label("Usage totals · USD", 22, top + 72, 14, white, 600);
    label("Last 30 days", w - 148, top + 72, 12, muted, 500, 126, false, "right");
    if (!rows?.length) {
      let message = "Loading usage…";
      if (error || status === "failed") message = "Usage unavailable";
      else if (!api) message = "Open Hush on desktop to see usage.";
      else if (rows) message = "No requests recorded in the last 30 days";
      label(message, 16, (h + top + 84) / 2, 14, muted, 450, w - 32, false, "center");
      return;
    }

    const blue = "#91baff";
    const half = w / 2;
    const partial = total.priced > 0 && total.priced < rows.length;
    box(14, top + 90, w - 28, 107, inset, line, 12);
    box(half, top + 102, 1, 47, line, null, 0);
    label("Reported API spend", 26, top + 110, 12, muted, 500, half - 34);
    label(
      partial ? "API estimate · partial" : "API equivalent (est.)",
      half + 14,
      top + 110,
      12,
      muted,
      500,
      half - 36
    );
    label(dollars.format(total.total_spend), 26, top + 136, 20, white, 650, half - 34);
    label(
      total.priced ? dollars.format(total.api_estimate) : "Unavailable",
      half + 14,
      top + 136,
      20,
      blue,
      650,
      half - 36
    );
    box(26, top + 160, w - 52, 1, line, null, 0);
    usage_counts(total, w, top + 178, true);

    const column = Math.min(106, w * 0.24);
    const cost_x = w - 26 - column * 2;
    label("Model · token usage", 26, top + 218, 12, muted, 550, cost_x - 32);
    label("Spend", cost_x, top + 218, 12, muted, 550, column, false, "right");
    label("API est.", cost_x + column, top + 218, 12, blue, 550, column, false, "right");
    scroll_list(spend, top + 232, Math.max(0, h - top - 240), rows.length, 60, (index, y) => {
      const row = rows[index];
      box(24, y, w - 48, 1, line, null, 0);
      label(display_model(row.model || "Unknown model"), 26, y + 17, 14, white, 550, cost_x - 30);
      label(
        dollars.format(row.total_spend),
        cost_x,
        y + 17,
        13,
        white,
        500,
        column,
        false,
        "right"
      );
      label(
        row.api_estimate === null ? "—" : dollars.format(row.api_estimate),
        cost_x + column,
        y + 17,
        13,
        blue,
        500,
        column,
        false,
        "right"
      );
      usage_counts(row, w, y + 40, false);
    });
  }

  function legacy_items() {
    return [
      [
        "Clear earlier chats",
        () => {
          localStorage.removeItem("hush.history");
          legacy.length = 0;
          open("settings");
        },
      ],
      ...legacy.map(({ text, reply, model }) => [
        text,
        () => resume({ id: crypto.randomUUID(), model, turns: [{ text, reply, steps: [] }] }),
      ]),
    ];
  }
  function close_menu(w) {
    button("Close", w - 44, 10, 34, 34, () => open());
    icon("close", w - 27, 27, 17, muted);
  }
  function menu_header(w, title, parent) {
    if (parent) {
      button("Back", 10, 10, 34, 34, () => open(parent));
      icon("back", 27, 27, 17, muted);
    }
    label(title, parent ? 50 : 19, 27, 16, white, 620, w - (parent ? 98 : 67));
    close_menu(w);
    box(14, 52, w - 28, 1, line, null, 0);
  }
  function draw_providers(w, h) {
    menu_header(w, "Add provider", "models");
    const options = [...Object.keys(providers), "custom"];
    const row = Math.floor((h - 62 - (error ? 26 : 0)) / options.length);
    let y = 57;
    for (const id of options) {
      const custom = id === "custom";
      const title = custom
        ? "Custom or local model"
        : id === "free"
          ? "OpenRouter · Free models"
          : providers[id];
      const account = connected_account(id);
      const key = models.some((name) => name.startsWith(`${id}/`));
      const center = y + row / 2;
      button(title, 10, y, w - 20, row, () => {
        provider = id;
        open(custom ? "add" : id !== "openai" || (key && !account) ? "connect" : "account");
      });
      const color = provider_colors[id];
      box(19, center - 13, 26, 26, color + "16", null, 7);
      icon(custom ? "layers" : id === "free" ? "branch" : id, 32, center, 16, color);
      label(title, 56, center, 14, white, 520, w - 102);
      if (!custom && w > 375) {
        const detail =
          account && key
            ? "Account + API"
            : account
              ? "Account connected"
              : key
                ? "API connected"
                : id === "openai"
                  ? "ChatGPT or API key"
                  : "API key";
        label(detail, w - 216, center, 12, account || key ? mint : muted, 450, 161, false, "right");
      }
      icon("next", w - 28, center, 14, muted);
      y += row;
    }
  }
  function model_choice(id) {
    const slash = id.indexOf("/");
    const route = slash < 0 ? "" : id.slice(0, slash);
    const name = id.slice(slash + 1);
    if (route === "free" && name.endsWith(":free")) {
      const vendor = name.indexOf("/");
      const detail = vendor < 0 ? "OpenRouter" : `OpenRouter · ${name.slice(0, vendor)}`;
      return { id, title: name.slice(vendor + 1, -5), detail: `${detail} · Free`, source: "free" };
    }
    if (route === "chatgpt")
      return { id, title: name, detail: "ChatGPT · Account", source: "openai" };
    if (Object.hasOwn(providers, route)) {
      return { id, title: name, detail: `${providers[route]} · API`, source: route };
    }
    return { id, title: display_model(id), detail: "Custom model", source: "custom" };
  }

  function update_model_choices(value) {
    query = value.trim().toLowerCase();
    model_choices = models.map(model_choice);
    if (query) {
      model_choices = model_choices.filter(({ id, detail }) =>
        `${id} ${display_model(id)} ${detail}`.toLowerCase().includes(query)
      );
    } else if (models.length) {
      model_choices.unshift({
        id: "",
        title: "Auto",
        detail: `Uses ${display_model(models[0])}`,
        source: "auto",
      });
    }
  }

  function filter_models(value) {
    update_model_choices(value);
    model_scroll.offset = 0;
    notice = "";
    redraw();
  }
  function draw_models(w, h) {
    close_menu(w);
    const compact = w < 390;
    const left = w - (compact ? 86 : 175);
    const search = field(
      "search",
      "Search models…",
      12,
      10,
      left - 20,
      34,
      14,
      "search",
      false,
      filter_models
    );
    icon("search", 29, 27, 16, muted);
    if (!search.value && query) set_value("search", query);
    button(
      "Add provider",
      left,
      10,
      compact ? 34 : 123,
      34,
      () => (api ? open("providers") : desktop_required()),
      "#203933",
      "#35584e"
    );
    icon("add", left + 17, 27, 16, mint, 2.3);
    if (!compact) label("Add provider", left + 31, 27, 13, mint, 550);
    const top = 80;
    const height = h - top - 8 - (notice || error ? 26 : 0);
    if (!model_choices.length) {
      const center = top + height / 2 - 20;
      icon(query ? "search" : "layers", w / 2, center - 24, 26, muted);
      label(
        query ? "No matching models" : "No models yet",
        0,
        center + 12,
        15,
        white,
        600,
        w,
        false,
        "center"
      );
      label(
        query ? "Try a different model or provider name" : "Add a provider to start chatting",
        0,
        center + 35,
        13,
        muted,
        450,
        w,
        false,
        "center"
      );
      return;
    }
    const count = query ? model_choices.length : models.length;
    label(query ? "Search results" : "Models", 19, 63, 14, white, 600);
    label(
      `${count} ${count === 1 ? "model" : "models"}`,
      0,
      63,
      12,
      muted,
      500,
      w - 24,
      false,
      "right"
    );
    scroll_list(
      model_scroll,
      top,
      height,
      model_choices.length,
      model_row,
      (index, y, start, visible) => {
        const { id, title, detail, source } = model_choices[index];
        const selected = id === model;
        const center = y + model_row / 2;
        const color = source === "auto" ? mint : provider_colors[source];
        const symbol =
          source === "custom" || source === "auto"
            ? "layers"
            : source === "free"
              ? "branch"
              : source;
        button(
          title,
          12,
          start,
          w - 31,
          visible,
          () => {
            choose_model(id);
            open();
          },
          selected ? "#203933" : null,
          selected ? "#35584e" : null,
          10
        );
        box(22, center - 16, 32, 32, color + "16", null, 9);
        icon(symbol, 38, top + center, 18, color);
        const width = w - (selected ? 126 : 96);
        label(title, 65, center - 9, 14, selected ? mint : white, 600, width);
        label(detail, 65, center + 10, 12, muted, 450, width);
        if (selected) {
          box(w - 52, center - 10, 20, 20, mint, null, 10);
          icon("check", w - 42, top + center, 13, ink, 2.8);
        }
      }
    );
  }
  function draw_menu(w, h) {
    if (menu === "details") {
      if (choosing_project) {
        label("Switching project…", 20, 27, 14, muted);
        return;
      }
      menu_header(w, selected_action.name);
      const project = selected_action.project || workspace.path || "Chat";
      label(`Run in: ${project}`, 20, 76, 13, muted, 500, w - 40);
      box(16, 100, w - 32, h - 158, inset, line);
      field("details", "Additional info…", 28, 112, w - 56, h - 182, 15);
      primary(w, h, "Run", () => run(selected_action));
      return;
    }
    if (spend) return draw_spend(w, h);
    if (menu === "limits") return draw_limits(w, h);
    if (menu === "settings") return draw_settings(w, h);
    if (menu === "session") return draw_session(w, h);
    if (menu === "branches") return draw_branches(w, h);
    if (menu === "build") return builds.draw(w, h);
    if (menu === "projects") return draw_projects(w, h);
    if (menu === "models") return draw_models(w, h);
    if (menu === "providers") return draw_providers(w, h);
    if (menu === "connect" || menu === "account") {
      menu_header(w, providers[provider], "providers");
      if (provider === "free") {
        label("Free models with tool support", 19, 80, 15, white, 600);
        label(
          "No credits required. Rate limits and availability vary.",
          19,
          105,
          13,
          muted,
          450,
          w - 38
        );
        button("Get OpenRouter key", 10, 181, 200, 34, () => api.openRouterKeys().catch(report));
        label("Get OpenRouter key ↗", 19, 198, 13, mint, 500);
      } else if (provider !== "openai") {
        label(provider === "gemini" ? "Gemini API key" : "Claude API key", 19, 80, 15, white, 600);
        label(
          `Sync models through LiteLLM with your ${provider === "gemini" ? "Google AI Studio" : "Anthropic"} API key.`,
          19,
          105,
          13,
          muted,
          450,
          w - 38
        );
      } else {
        box(16, 64, w - 32, 36, inset, line, 10);
        const width = (w - 44) / 2;
        for (const [mode, title, x] of [
          ["account", "Account", 19],
          ["connect", "API key", w / 2 + 3],
        ]) {
          button(
            title,
            x,
            67,
            width,
            30,
            () => {
              if (!saving) open(mode);
            },
            mode === menu ? "#2c3846" : null
          );
          const color = mode === menu ? white : muted;
          icon(mode === "account" ? "account" : "key", x + width / 2 - 34, 82, 15, color);
          label(title, x + width / 2 - 19, 82, 13, color, 550);
        }
        if (menu === "account") {
          const connected = connected_account(provider);
          if (device_code) {
            label(`Device code: ${device_code}`, 19, 125, 16, mint, 600, w - 38, true);
            label(
              "Enter this code only at auth.openai.com. Never share it.",
              19,
              151,
              13,
              muted,
              450,
              w - 38
            );
            button(
              "Open ChatGPT",
              16,
              h - 45,
              w - 236,
              34,
              () => api.chatgptLogin().catch(report),
              mint
            );
            label("Open ChatGPT ↗", 16, h - 28, 13, ink, 650, w - 236, false, "center");
            primary(w, h, "Cancel", () => api.stop().catch(report), "close");
            return;
          }
          label("ChatGPT plan via LiteLLM", 19, 127, 15, white, 600, w - (connected ? 140 : 38));
          label(
            error || notice || "Enable device code login in ChatGPT security settings.",
            19,
            151,
            13,
            error ? "#ffadab" : notice ? mint : muted,
            450,
            w - 40
          );
          if (w > 400) {
            button("ChatGPT usage", 10, h - 45, 156, 34, () => api.chatgptUsage().catch(report));
            label("ChatGPT usage ↗", 19, h - 28, 13, mint, 500);
          }
          if (connected && !saving) {
            button("Disconnect from Hush", w - 117, 112, 101, 30, () => configure_account(false));
            label("Disconnect", w - 117, 127, 13, "#ffada6", 500, 101, false, "center");
          }
          const action = saving ? "Cancel" : "Continue with ChatGPT";
          button(
            action,
            w - 208,
            h - 45,
            192,
            34,
            () => (saving ? api.stop().catch(report) : configure_account(true)),
            white,
            null,
            9
          );
          label(action, w - 208, h - 28, 13, ink, 650, 192, false, "center");
          return;
        }
        label("Sync the chat models available to this key.", 19, 121, 13, muted, 450, w - 38);
      }
      field("key", `${providers[provider]} API key`, 16, 137, w - 32, 36, 14, "password", saving);
      primary(w, h, saving ? "…" : "Sync", save_provider, "check");
      return;
    }
    if (menu === "add") {
      menu_header(w, "Custom or local model", "providers");
      const width = (w - 42) / 2;
      field("alias", "Alias", 16, 72, width, 38, 14, "text");
      field("provider", "Provider/model", 26 + width, 72, width, 38, 14, "text");
      field("key", "API key", 16, 122, width, 38, 14, "password");
      field("base", "API base (optional)", 26 + width, 122, width, 38, 14, "url");
      primary(w, h, saving ? "…" : "Save", save_model, "check");
      return;
    }
    const list = legacy_items();
    menu_header(w, "Earlier unassigned chats", "settings");
    const pages = Math.ceil(list.length / 4);
    for (let i = 0; i < 4; i++) {
      const item = list[page * 4 + i];
      if (!item) break;
      const row = pages > 1 || error ? 34 : 42;
      const y = 57 + i * row;
      if (item[1]) button(item[0], 11, y, w - 22, row, item[1]);
      label(item[0], 20, y + row / 2, 14, white, 450, w - 64);
      if (item[1]) icon("next", w - 27, y + row / 2, 14, muted);
    }
    if (pages > 1) {
      if (page > 0) {
        button("Previous", w - 110, h - 32, 30, 28, () => page--);
        icon("back", w - 95, h - 18, 14);
      }
      label(`${page + 1}/${pages}`, w - 70, h - 18, 12, muted);
      if (page + 1 < pages) {
        button("Next", w - 42, h - 32, 30, 28, () => page++);
        icon("next", w - 27, h - 18, 14);
      }
    }
  }
  function draw(w, h) {
    const show_footer = !choosing_project && (!menu || (spend && !spend.from_settings));
    const footer_top = show_footer ? h - 44 : h;
    const sessions_min = sessions_expanded ? 84 : section_header_height;
    const actions_max = actions_expanded ? expanded_actions_height : section_header_height;
    const panel_height = Math.min(232, Math.max(164, footer_top - sessions_min - actions_max));
    if (menu) draw_menu(w, footer_top);
    else {
      header(w);
      box(12, 49, w - 24, panel_height - 105, inset, line, 11);
      compose(w, panel_height);
      if (!choosing_project && !files.draw(w, panel_height, footer_top - panel_height)) {
        const actions_top = Math.max(panel_height + sessions_min, footer_top - actions_max);
        draw_sessions(w, panel_height, actions_top - panel_height);
        draw_actions(w, actions_top, footer_top - actions_top, actions_expanded, () => {
          actions_expanded = !actions_expanded;
        });
      }
    }
    if (show_footer) draw_footer(w, footer_top);
    if (menu !== "account" && menu !== "session" && (error || notice)) {
      const y = menu
        ? footer_top - (menu === "connect" || menu === "add" ? 28 : 18)
        : panel_height - 78;
      const width = w - (menu === "branches" || menu === "projects" ? 36 : menu ? 145 : 56);
      label(error || notice, menu ? 18 : 25, y, 13, error ? "#ffadab" : mint, 450, width);
    }
  }
  window.addEventListener("keydown", (event) => {
    if (choosing_project) return;
    if (event.key === "Escape") {
      if (menu) open();
      else if (!event.repeat) api?.hidePanel();
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      if (menu === "session" && controls[viewing?.turns.at(-1).task?.question_id]?.is_focused) {
        event.preventDefault();
        answer_task();
      } else if (menu === "details") {
        event.preventDefault();
        run(selected_action);
      } else if (menu === "connect") save_provider();
      else if (menu === "add") save_model();
      else if (menu === "branches" && branch_list.creating) create_branch();
      else if (!menu && prompt()?.is_focused) {
        event.preventDefault();
        run();
      }
    }
  });
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => {
    event.preventDefault();
    attach(Array.from(event.dataTransfer.files));
  });
  window.addEventListener("paste", (event) => {
    if (event.clipboardData.files.length) {
      event.preventDefault();
      attach(Array.from(event.clipboardData.files));
    }
  });
  return { redraw, ready, prompt };
}
