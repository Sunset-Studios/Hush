import { create_widgets, mint, muted, white, ink, line, inset, surface } from "./widgets.js";

export function mount_hush() {
  const api = window.hush;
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
  } = create_widgets(draw);
  const model_scroll = { offset: 0 };
  const model_row = 34;
  const project_scroll = { offset: 0 };
  let workspace = { name: "Projects", branch: "", projects: [], path: null };
  let choosing_project = false;
  let status = api ? "starting" : "Desktop required";
  let view = "compose",
    menu = "",
    notice = "",
    error = "",
    page = 0;
  let models = [],
    provider = "",
    query = "",
    model = localStorage.getItem("hush.model") || "",
    spend = [],
    messages = [],
    attachment = null;
  let history = JSON.parse(localStorage.getItem("hush.history") || "[]");
  let started = 0,
    active_model = "",
    activity = false,
    saving = false,
    submitted = "";
  const prompt = () => controls.prompt;
  const providers = { gemini: "Gemini", openai: "OpenAI", anthropic: "Anthropic" };
  let device_code = "";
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
    redraw();
  }
  function connected_account(id) {
    return id === "openai" && models.some((name) => name.startsWith("chatgpt/"));
  }
  function display_model(id) {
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
        await refresh_models();
      } else if (status === "failed") throw new Error(result.error);
      else setTimeout(connect, 800);
      redraw();
    } catch (reason) {
      report(reason);
    }
  }
  if (api)
    api
      .workspace()
      .then((value) => {
        workspace = value;
        if (!workspace.path && workspace.projects.length)
          notice = "Last project unavailable. Choose another folder.";
        redraw();
      })
      .catch(report);
  connect();
  focus("prompt");

  function open(next = "", models_updated = false) {
    if (menu === "account" && saving) api.stop().catch(report);
    if (["add", "connect"].includes(menu)) set_value("key", "");
    menu = next;
    page = 0;
    notice = "";
    if (status !== "failed") error = "";
    if (next === "projects") project_scroll.offset = 0;
    else if (next === "models") {
      if (!models_updated && status === "ready" && connected_account("openai"))
        refresh_models().catch(report);
      query = "";
      model_scroll.offset = model ? Math.max(0, models.indexOf(model) - 1) * model_row : 0;
      set_value("search", "");
      focus("search");
    } else if (next === "connect") focus("key");
    else if (next === "add") focus("alias");
    else if (!next) focus("prompt");
    if (next === "spend" && status === "ready") {
      api
        .spend()
        .then((data) => {
          spend = data;
          redraw();
        })
        .catch(report);
    }
    redraw();
  }
  function reset() {
    messages = [];
    clear_attachment();
    error = "";
    view = "compose";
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
        if (changed) reset();
        else open();
      }
    } catch (reason) {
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
        const file = await api.openAttachment();
        if (file) await attach(new File([file.bytes], file.name, { type: file.type }));
      } else if (window.showOpenFilePicker) {
        const [handle] = await window.showOpenFilePicker();
        await attach(await handle.getFile());
      } else {
        notice = "Drop or paste a file to attach it.";
        redraw();
      }
    } catch (reason) {
      if (reason.name !== "AbortError") report(reason);
    }
  }
  function clear_attachment() {
    attachment?.image?.close();
    attachment = null;
  }
  async function attach(file) {
    if (!file || view !== "compose" || menu) return;
    if (file.size > 5 * 1024 * 1024) {
      notice = "Choose a file smaller than 5 MB.";
      redraw();
      return;
    }
    try {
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
      clear_attachment();
      attachment = item;
      notice = "";
      error = "";
      focus("prompt");
    } catch (reason) {
      report(reason);
    }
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
        query = `${selected}/`;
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
          query = "chatgpt/";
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
  async function run() {
    if (menu || view === "running") return;
    const text = prompt().value.trim();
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
    const content = attachment?.url
      ? [
          { type: "text", text },
          { type: "image_url", image_url: { url: attachment.url } },
        ]
      : attachment
        ? `${text}\n\n${attachment.name}:\n${attachment.text}`
        : text;
    const previous = view;
    const pending = [...messages, { role: "user", content }];
    active_model = model || models[0];
    activity = false;
    started = Date.now();
    submitted = text;
    view = "running";
    error = notice = "";
    set_value("prompt", "");
    redraw();
    try {
      const context = !workspace.path
        ? []
        : [
            {
              role: "system",
              content: `Workspace: ${workspace.name}. Branch: ${workspace.branch || "unknown"}. Only explicitly attached files are available. You cannot edit files or run commands.`,
            },
          ];
      const result = await api.chat({ model: active_model, messages: [...context, ...pending] });
      const reply = result.choices[0].message.content;
      if (typeof reply !== "string") throw new Error("No text returned by the model.");
      messages = [...pending, { role: "assistant", content: reply }];
      clear_attachment();
      view = "result";
      history = [{ text, reply, model: active_model }, ...history].slice(0, 30);
      try {
        localStorage.setItem("hush.history", JSON.stringify(history));
      } catch {
        notice = "History could not be saved on this device.";
      }
    } catch (reason) {
      view = previous;
      set_value("prompt", [text, prompt().value].filter(Boolean).join("\n"));
      if (!/abort/i.test(reason.message)) report(reason);
      else notice = "Request stopped";
    }
    focus("prompt");
  }

  function header(w) {
    const small = w < 390;
    icon("logo", 27, 25, 25);
    if (!small) label("Hush", 45, 25, 16, white, 650);
    const start = small ? 49 : 99;
    box(start, 17, 1, 16, line, null, 0);
    const max_name = Math.max(0, Math.min(140, w - start - 166));
    const title = workspace.name;
    const width = label(title, start + 37, 25, 13, white, 500, max_name);
    const expanded = menu === "projects";
    if (view !== "running" && !choosing_project)
      button("Projects", start + 8, 8, width + 63, 34, () => open(expanded ? "" : "projects"));
    icon("folder", start + 21, 25, 16, muted);
    icon(expanded ? "up" : "down", start + width + 50, 25, 13, expanded ? mint : muted);
    const branch = start + width + 78;
    if (workspace.branch && branch + 68 < w - 90) {
      icon("branch", branch, 25, 15, muted);
      label(workspace.branch, branch + 14, 25, 12, muted, 400, w - branch - 106, true);
    }
    if (view !== "running" && !choosing_project) {
      button("History", w - 79, 8, 34, 34, () => open("history"));
      icon("history", w - 62, 25, 17, muted);
      button("More options", w - 43, 8, 34, 34, () => open("options"));
      icon("more", w - 26, 25, 18, muted, 4);
    }
  }

  function draw_projects(w, h) {
    header(w);
    const projects = workspace.projects;
    const bottom = h - (notice || error ? 78 : 51);
    box(10, 46, w - 20, bottom - 3, surface, line, 11);
    if (!projects.length)
      label("No saved projects yet", 0, (bottom + 50) / 2, 14, muted, 450, w, false, "center");
    scroll_list(
      project_scroll,
      51,
      bottom - 54,
      projects.length,
      42,
      (index, y, start, visible) => {
        const project = projects[index];
        const selected = project.path === workspace.path;
        button(
          project.name,
          16,
          start,
          w - 36,
          visible,
          () => folder(project.path),
          selected ? "#203933" : null
        );
        label(project.name, 29, y + 13, 14, selected ? mint : white, 550, w - 84);
        label(project.path, 29, y + 30, 12, muted, 400, w - 84);
        if (selected) label("✓", w - 46, y + 21, 15, mint, 600);
      }
    );
    box(21, bottom, w - 42, 1, line, null, 0);
    button("Add project", 16, bottom + 4, w - 32, 34, () => folder());
    icon("add", 35, bottom + 21, 17, mint);
    label(choosing_project ? "Opening…" : "Add project", 52, bottom + 21, 14, mint, 550);
  }

  function primary(w, h, title, action, symbol = "enter") {
    const stop = symbol === "stop";
    button(title, w - 96, h - 45, 84, 34, action, stop ? surface : mint, stop ? line : null, 9);
    const color = stop ? white : ink;
    icon(symbol, w - 31, h - 28, 15, color, 2.3);
    label(title, w - 92, h - 28, 13, color, 650, 48, false, "center");
  }
  function compose(w, h) {
    field(
      "prompt",
      "What would you like to do?",
      25,
      61,
      w - 50,
      h - 122 - (attachment || notice || error ? 36 : 0),
      15
    );
    if (attachment && !error && !notice) {
      const chip = Math.min(w - 50, 210, attachment.name.length * 8 + (attachment.image ? 76 : 44));
      button(
        "Remove attachment",
        25,
        h - 94,
        chip,
        30,
        () => {
          clear_attachment();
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
          ctx.roundRect(30, h - 89, 31, 20, 4);
          ctx.clip();
          ctx.drawImage(attachment.image, 30, h - 89, 31, 20);
          ctx.restore();
        });
      }
      const offset = attachment.image ? 43 : 9;
      label(attachment.name, 25 + offset, h - 79, 13, white, 450, chip - offset - 26);
      icon("close", 25 + chip - 14, h - 79, 14, muted);
    }
    button("Attach file", 12, h - 45, 34, 34, pick_file, surface, line, 9);
    icon("attach", 30, h - 28, 17);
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
    primary(w, h, "Run", run);
  }
  function running(w, h) {
    const elapsed = Math.floor((Date.now() - started) / 1000);
    label(submitted, 25, 73, 15, white, 550, w - 50);
    icon("spinner", 34, 107, 18, mint, 2.5);
    label("Waiting for response…", 53, 107, 14, white, 450, w - 133);
    label(
      `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, "0")}`,
      w - 68,
      107,
      13,
      muted,
      400,
      56,
      true
    );
    box(25, h - 97, w - 50, 1, line, null, 0);
    button("Activity", 19, h - 93, w - 38, 34, () => {
      activity = !activity;
    });
    icon(activity ? "down" : "next", 34, h - 76, 14);
    label(
      activity ? `LiteLLM  →  ${display_model(active_model)}` : "Activity",
      53,
      h - 76,
      13,
      white,
      500,
      w - 78
    );
    field("prompt", "Add instructions…", 20, h - 37, w - 128, 23);
    primary(w, h, "Stop", () => api.stop().catch(report), "stop");
    redraw();
  }
  function result(w, h) {
    box(25, 61, 18, 18, mint, null, 9);
    icon("check", 34, 70, 13, ink, 3);
    label(display_model(active_model), 51, 70, 14, white, 600, w - 150);
    button("New chat", w - 94, 55, 76, 30, reset);
    label("New chat", w - 85, 70, 13, mint, 500);
    const output = field(
      "answer",
      "Model response",
      25,
      88,
      w - 50,
      h - 152 - (notice || error ? 36 : 0),
      14,
      "multiline",
      true
    );
    if (output.value !== messages.at(-1).content) set_value("answer", messages.at(-1).content);
    field("prompt", "Ask a follow-up…", 20, h - 37, w - 128, 23);
    primary(w, h, "Run", run);
  }
  function items() {
    switch (menu) {
      case "options":
        return [
          ["New chat", reset],
          ["Models", () => open("models")],
          ["Model spending", () => open("spend")],
          [
            "Clear local history",
            () => {
              history = [];
              localStorage.removeItem("hush.history");
              open();
            },
          ],
        ];
      case "history":
        return history.map((entry) => [
          entry.text,
          () => {
            reset();
            active_model = entry.model;
            model = entry.model;
            messages = [
              { role: "user", content: entry.text },
              { role: "assistant", content: entry.reply },
            ];
            view = "result";
          },
        ]);
      case "spend":
        return spend.map((row) => [`${row.model}     $${Number(row.total_spend).toFixed(5)}`]);
    }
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
    label(title, parent ? 50 : 19, 27, 16, white, 620);
    close_menu(w);
    box(14, 52, w - 28, 1, line, null, 0);
  }
  function draw_providers(w, h) {
    menu_header(w, "Add provider", "models");
    const row = Math.floor((h - 62 - (error ? 26 : 0)) / 4);
    let y = 57;
    for (const id of ["gemini", "openai", "anthropic", "custom"]) {
      const custom = id === "custom";
      const title = custom ? "Custom or local model" : providers[id];
      const account = connected_account(id);
      const key = models.some((name) => name.startsWith(`${id}/`));
      const center = y + row / 2;
      button(title, 10, y, w - 20, row, () => {
        provider = id;
        open(custom ? "add" : id !== "openai" || (key && !account) ? "connect" : "account");
      });
      const color = { gemini: "#91baff", openai: mint, anthropic: "#ffad8c", custom: muted }[id];
      box(19, center - 13, 26, 26, color + "16", null, 7);
      icon(custom ? "layers" : id, 32, center, 16, color);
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
  function filter_models(value) {
    query = value.trim().toLowerCase();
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
    const choices = query
      ? models.filter((name) => `${name} ${display_model(name)}`.toLowerCase().includes(query))
      : ["", ...models];
    if (!choices.length) label("No matching models", 0, h / 2, 14, muted, 450, w, false, "center");
    if (!models.length && !query)
      label("Add a provider to start chatting", 0, 132, 14, muted, 450, w, false, "center");
    const height = h - 62 - (notice || error ? 26 : 0);
    scroll_list(model_scroll, 54, height, choices.length, model_row, (index, y, start, visible) => {
      const name = choices[index];
      const title =
        display_model(name) || (models.length ? `Auto · ${display_model(models[0])}` : "Auto");
      const selected = name === model;
      button(
        title,
        11,
        start,
        w - 30,
        visible,
        () => {
          choose_model(name);
          open();
        },
        selected ? "#203933" : null
      );
      label(
        title,
        23,
        y + model_row / 2,
        14,
        selected ? mint : white,
        selected ? 550 : 450,
        w - 70
      );
      if (selected) label("✓", w - 41, y + model_row / 2, 14, mint, 600);
    });
  }
  function draw_menu(w, h) {
    if (menu === "projects") return draw_projects(w, h);
    if (menu === "models") return draw_models(w, h);
    if (menu === "providers") return draw_providers(w, h);
    if (menu === "connect" || menu === "account") {
      menu_header(w, providers[provider], "providers");
      if (provider !== "openai") {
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
    const list = items();
    const title = {
      history: "History",
      spend: "Model spending · Last 30 days",
      options: "Options",
    }[menu];
    menu_header(w, title, menu === "spend" ? "options" : "");
    if (menu === "options")
      label(status, w - 202, 27, 12, status === "ready" ? mint : muted, 500, 143, false, "right");
    if (!list.length)
      label(
        menu === "history" ? "No conversations yet" : "No spending recorded",
        20,
        109,
        14,
        muted
      );
    const pages = Math.ceil(list.length / 4);
    for (let i = 0; i < 4; i++) {
      const item = list[page * 4 + i];
      if (!item) break;
      const row = pages > 1 || error ? 34 : 42;
      const y = 57 + i * row;
      if (item[1]) button(item[0], 11, y, w - 22, row, item[1]);
      label(
        item[0],
        20,
        y + row / 2,
        14,
        menu === "options" && i === 3 ? "#ffada6" : white,
        450,
        w - 64
      );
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
    if (!menu) {
      header(w);
      box(12, 49, w - 24, h - 105, inset, line, 11);
    }
    if (menu) draw_menu(w, h);
    else if (view === "compose") compose(w, h);
    else if (view === "running") running(w, h);
    else result(w, h);
    if (menu !== "account" && (error || notice)) {
      const y = menu ? h - (menu === "connect" || menu === "add" ? 28 : 18) : h - 78;
      const width = w - (menu ? 145 : 56);
      label(error || notice, menu ? 18 : 25, y, 13, error ? "#ffadab" : mint, 450, width);
    }
  }
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && menu) open();
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      if (menu === "connect") save_provider();
      else if (menu === "add") save_model();
      else if (!menu && prompt()?.is_focused && view !== "running") {
        event.preventDefault();
        run();
      }
    }
  });
  window.addEventListener("dragover", (event) => event.preventDefault());
  window.addEventListener("drop", (event) => {
    event.preventDefault();
    attach(event.dataTransfer.files[0]);
  });
  window.addEventListener("paste", (event) => {
    if (event.clipboardData.files.length) {
      event.preventDefault();
      attach(event.clipboardData.files[0]);
    }
  });
  return { redraw, ready, prompt };
}
