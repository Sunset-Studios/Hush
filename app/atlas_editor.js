import { call_surface } from "./atlas_calls.js";
import { toolbar } from "./atlas_shell.js";
import { family, fit_label, status_colors } from "./atlas_canvas.js";
import { white, muted } from "./widgets.js";
import {
  file_callers,
  function_at_line,
  revision_graph,
  visible_neighbors,
} from "./atlas_index.js";
import { unifiedMergeView, getChunks, goToNextChunk, goToPreviousChunk } from "@codemirror/merge";
import { basicSetup } from "codemirror";
import { BlockType, Decoration, EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { javascript } from "@codemirror/lang-javascript";
import { widest_line } from "./atlas_layout.js";
import { button, element } from "./atlas_graph.js";

const current_change_line = Decoration.line({ class: "cm-currentChange" });
const current_change = EditorView.decorations.compute(["doc", "selection"], (state) => {
  const { head } = state.selection.main;
  const chunk = getChunks(state)?.chunks.find(
    (change) => change.fromB <= head && head <= change.endB
  );
  if (!chunk) return Decoration.none;

  const lines = [];
  for (let pos = chunk.fromB; pos <= chunk.endB; pos = state.doc.lineAt(pos).to + 1) {
    lines.push(current_change_line.range(pos));
  }
  return Decoration.set(lines);
});

function editor_extensions(path, text) {
  const extensions = [
    basicSetup,
    oneDark,
    EditorState.lineSeparator.of(text.includes("\r\n") ? "\r\n" : "\n"),
  ];
  if (/\.[cm]?[jt]sx?$/i.test(path))
    extensions.push(javascript({ typescript: /tsx?$/i.test(path), jsx: /x$/i.test(path) }));
  return extensions;
}

function fit_editor(view, original, fit) {
  const previous = original ? widest_line(original.split(/\r?\n/), view.state.tabSize) : 0;
  const context = document.createElement("canvas").getContext("2d");
  let measured, columns;
  const measure = {
    read(view) {
      const { doc, tabSize } = view.state;
      if (doc !== measured) {
        columns = Math.max(previous, widest_line(doc.iterLines(), tabSize));
        measured = doc;
      }
      const line = view.contentDOM.querySelector(".cm-line");
      if (!line) return;
      const style = getComputedStyle(line);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      context.font = style.font;
      const chrome =
        view.dom.parentElement.offsetWidth -
        view.scrollDOM.clientWidth +
        view.contentDOM.offsetLeft;
      return chrome + padding + columns * context.measureText("0").width;
    },
    write(width) {
      if (width) fit(width);
    },
  };
  view.requestMeasure(measure);
  return () => view.requestMeasure(measure);
}

export function create_editors(dirty_changed, layout, drafts, live, state, fit) {
  const views = new Map();
  function update_draft(file, text) {
    if (text === file.text) drafts.delete(file.path);
    else drafts.set(file.path, { text, original: file.text });
    dirty_changed();
  }
  function clear() {
    for (const view of views.values()) view.dispose();
    views.clear();
  }
  function mount(parent, fn, save, close, options = {}) {
    const file = fn.file;
    const { readonly, diff } = options;
    const text = readonly ? file.text : (drafts.get(file.path)?.text ?? file.text);
    const card = element(parent, "article", "source");
    let title = fn.name;
    const actions = toolbar(card, "source-actions", 54, 10, (ctx, width, height, head_width) => {
      ctx.font = `700 13px ${family}`;
      const limit = Math.min(width, head_width * 0.34);
      ctx.fillStyle = white;
      ctx.fillText(fit_label(ctx, title, limit), 0, height / 2 + 1);
      const x = Math.min(limit, ctx.measureText(title).width) + 10;
      ctx.font = `13px ${family}`;
      ctx.fillStyle = muted;
      if (width > x) ctx.fillText(fit_label(ctx, file.path, width - x), x, height / 2 + 1);
    });
    const caption = element(actions.canvas, "span");
    caption.role = "heading";
    if (options.toggle_calls) {
      const toggle = actions.add(
        "Call graph",
        "Show calls and class or object references",
        options.toggle_calls
      );
      toggle.button.ariaPressed = String(options.show_calls);
    }
    const save_button =
      !readonly && actions.add("Saved", "Save file (Ctrl / Cmd S)", () => save(file));
    if (close) actions.add("×", "Collapse editor", close);
    const extensions = editor_extensions(file.path, text);
    extensions.push(
      EditorView.scrollHandler.of((view, range, options) => {
        if (options.y !== "start") return false;
        view.scrollDOM.scrollTop = view.lineBlockAt(range.head).top / view.scaleY - options.yMargin;
        return true;
      })
    );
    if (!close) extensions.push(EditorView.lineWrapping);
    if (readonly) extensions.push(EditorState.readOnly.of(true));
    if (diff) {
      if (diff.removed) card.classList.add("removed");
      else
        extensions.push(
          unifiedMergeView({
            original: diff.original,
            mergeControls: false,
            diffConfig: { scanLimit: 1000, timeout: 250 },
          }),
          current_change
        );
    }
    const update_label = () => {
      if (!save_button) return;
      const label = drafts.has(file.path) ? "● Save" : "Saved";
      if (save_button.text === label) return;
      save_button.text = save_button.button.textContent = label;
      actions.layout();
    };
    update_label();
    let syncing = false;
    let measure;
    extensions.push(
      EditorView.updateListener.of((update) => {
        if (state.width == null && (update.docChanged || update.geometryChanged)) measure?.();
        if (
          options.refresh &&
          (update.selectionSet ||
            update.docChanged ||
            update.geometryChanged ||
            update.viewportChanged)
        )
          options.refresh();
        if (!update.docChanged || syncing) return;
        const text = update.state.sliceDoc();
        update_draft(file, text);
        for (const [view, other] of live) {
          if (other.path !== file.path || view.state.readOnly) continue;
          view.update_label();
          if (view !== update.view) view.sync(update.changes);
        }
      })
    );
    const view = new EditorView({
      parent: card,
      doc: text,
      extensions,
    });
    if (!close && state.width == null) measure = fit_editor(view, diff?.original, fit);
    view.update_label = update_label;
    view.sync = (changes) => {
      syncing = true;
      try {
        view.dispatch({ changes });
      } finally {
        syncing = false;
      }
    };
    views.set(fn, view);
    live.set(view, file);
    view.set_title = (name) => {
      if (name === title && caption.ariaLabel) return;
      title = name;
      caption.ariaLabel = `${title} ${file.path}`;
      actions.invalidate();
    };
    view.set_title(title);
    view.dispose = () => {
      live.delete(view);
      actions.invalidate.dispose();
      view.destroy();
    };
    if (!close && state.selection && state.doc.eq(view.state.doc)) {
      view.dispatch({ selection: state.selection });
      view.scrollDOM.scrollTop = state.top;
      view.scrollDOM.scrollLeft = state.left;
      if (state.focused) view.focus();
      state.selection = state.doc = null;
      return view;
    }
    const first = diff && getChunks(view.state)?.chunks[0];
    const pos = first
      ? Math.min(first.fromB, view.state.doc.length)
      : view.state.doc.line(Math.min(fn.line, view.state.doc.lines)).from;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: first ? "center" : "start", yMargin: 35 }),
    });
    return view;
  }
  function remember() {
    const main = views.values().next().value;
    if (!main || main.state.readOnly) return;
    state.doc = main.state.doc;
    state.selection = main.state.selection;
    state.focused = main.hasFocus;
    state.top = main.scrollDOM.scrollTop;
    state.left = main.scrollDOM.scrollLeft;
  }
  function jump(line) {
    const main = views.values().next().value;
    if (!main) return;
    const anchor = main.state.doc.line(Math.min(line, main.state.doc.lines)).from;
    main.dispatch({
      selection: { anchor },
      effects: EditorView.scrollIntoView(anchor, { y: "center" }),
    });
    main.focus();
  }
  return { drafts, views, clear, mount, layout, state, remember, jump };
}

function visible_lines(view, parent) {
  const origin = parent.getBoundingClientRect().top;
  const box = view.scrollDOM.getBoundingClientRect();
  const offset = view.documentTop;
  const top = box.top - offset;
  const bottom = top + view.scrollDOM.clientHeight * view.scaleY;
  const lines = new Map();
  function include(block) {
    if (block.bottom <= top || block.top >= bottom) return;
    if (Array.isArray(block.type)) block.type.forEach(include);
    else if (block.type === BlockType.Text) {
      const center = (Math.max(top, block.top) + Math.min(bottom, block.bottom)) / 2;
      lines.set(view.state.doc.lineAt(block.from).number, (offset + center - origin) / view.scaleY);
    }
  }
  view.viewportLineBlocks.forEach(include);
  return lines;
}

// Width animations move connectors without changing the indexed references.
function same_visible_lines(lines, previous) {
  if (lines.size !== previous?.size) return false;
  for (const line of lines.keys()) if (!previous.has(line)) return false;
  return true;
}

export function draw_code(parent, fn, functions, editors, save, open, diff) {
  const calls = call_surface(parent, editors.state.show_calls, editors.layout);
  const { left, middle, right } = calls;
  let callers = diff?.callers;
  let previous_lines;
  let frame;
  function refresh() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!parent.contains(main.dom)) return;
        const lines = visible_lines(main, parent);
        const cursor = main.state.doc.lineAt(main.state.selection.main.head).number;
        const line = lines.has(cursor) ? cursor : lines.keys().next().value;
        const title = (line && function_at_line(fn.file, line)?.name) || fn.file.name;
        main.set_title(title);
        if (!editors.state.show_calls) return;
        if (!same_visible_lines(lines, previous_lines)) {
          callers ??= file_callers(fn.file, functions);
          const { incoming, outgoing } = visible_neighbors(fn.file, callers, lines);
          reconcile(left, incoming);
          reconcile(right, outgoing);
          previous_lines = lines;
        }
        calls.update(lines);
      });
  }
  const tools = diff?.toolbar(middle);
  const main = editors.mount(middle, fn, save, null, {
    readonly: diff?.readonly,
    diff,
    refresh,
    show_calls: editors.state.show_calls,
    toggle_calls(event) {
      editors.state.show_calls = !editors.state.show_calls;
      event.currentTarget.ariaPressed = String(editors.state.show_calls);
      calls.toggle(editors.state.show_calls);
      refresh();
    },
  });
  if (diff) diff.view = main;

  function remove_editor(column, entry, other) {
    if (!entry.expanded) return;
    editors.views.get(other)?.dispose();
    editors.views.delete(other);
    entry.expanded = false;
    column.expanded--;
  }
  function neighbor(column, other, entry) {
    const card = element(column.host, "div", "neighbor");
    entry.card = card;
    function collapse() {
      if (entry.expanded) refresh();
      remove_editor(column, entry, other);
      card.replaceChildren();
      card.classList.remove("expanded");
      const local = other.file === fn.file;
      const label =
        other.kind === "class" || other.kind === "object"
          ? `${other.kind} ${other.name}`
          : other.name;
      entry.label = label;
      entry.link = button(card, label, other.file.path, () => {
        if (!local) return open(other);
        editors.jump(other.line);
      });
      entry.detail = `${other.file.name}:${entry.line}`;
      entry.link.ariaLabel = `${label} ${entry.detail}`;
      if (other !== fn)
        entry.expand = button(card, "+", "Expand alongside", () => {
          if (editors.views.has(other)) return;
          card.replaceChildren();
          card.classList.add("expanded");
          entry.expanded = true;
          column.expanded++;
          editors.mount(card, other, save, collapse, { readonly: local && diff?.readonly });
          refresh();
        });
    }
    collapse();
  }
  function reconcile(column, visible) {
    const { cards } = column;
    for (const [other, entry] of cards) {
      if (visible.has(other)) continue;
      remove_editor(column, entry, other);
      entry.card.remove();
      cards.delete(other);
    }
    for (const [other, next] of visible) {
      const entry = cards.get(other);
      if (!entry) {
        cards.set(other, next);
        neighbor(column, other, next);
      } else {
        entry.anchors = next.anchors;
        if (entry.line !== next.line) {
          entry.line = next.line;
          entry.detail = `${other.file.name}:${entry.line}`;
          entry.measured = null;
          entry.link.ariaLabel = `${entry.label} ${entry.detail}`;
        }
      }
    }
  }
  refresh();
  main.scrollDOM.onscroll = refresh;
  const observer = new ResizeObserver(refresh);
  observer.observe(main.dom);
  return () => {
    cancelAnimationFrame(frame);
    tools?.invalidate.dispose();
    calls.dispose();
    observer.disconnect();
  };
}

export function draw_diff(parent, file, index, editors, save, revert, open) {
  const loading = element(parent, "article", "preview diff", "Loading diff…");
  let dispose;
  async function load() {
    let data;
    try {
      data = await window.hush.atlasDiff(file.path);
    } catch (error) {
      loading.textContent = error.message;
      return;
    }
    if (!loading.isConnected) return;
    function add_revert(head) {
      const discard = head.add(
        "",
        "Revert file: discard all changes to this file",
        () => revert(file, data.version),
        40,
        40,
        "discard"
      ).button;
      discard.setAttribute("aria-label", "Revert file");
      discard.disabled = !data.version;
    }
    const draft = editors.drafts.get(file.path);
    if (data.error || (draft && draft.original !== data.working)) {
      loading.textContent =
        data.error || "File changed on disk. Your unsaved draft has been retained.";
      const working = index.files.find((entry) => entry.path === file.path);
      const head = toolbar(loading, "diff-tools", 40, 4);
      dispose = head.invalidate.dispose;
      if (working?.preview && !data.deleted)
        head.add("Open file", "Open working copy in Filesystem", () => open(working));
      add_revert(head);
      return;
    }
    function compare(staged) {
      dispose?.();
      editors.clear();
      parent.replaceChildren();
      const removed = staged ? !data.staged && !!data.original : data.deleted;
      const text = removed ? data.original : staged ? data.staged : data.working;
      const readonly = staged || removed;
      const source = readonly ? text : (editors.drafts.get(file.path)?.text ?? text);
      const graph = revision_graph(index, file.path, source);
      graph.file.text = text;
      const target = { file: graph.file, name: file.name, line: 1 };
      const diff = {
        original: data.original,
        removed,
        readonly,
        callers: graph.callers,
        toolbar(middle) {
          const head = toolbar(middle, "diff-tools", 40, 4);
          if (!removed) {
            head.add("↑", "Previous change", () => goToPreviousChunk(diff.view));
            head.add("↓", "Next change", () => goToNextChunk(diff.view));
          }
          head.caption(file.status, status_colors[file.status]);
          if (data.staged !== undefined) {
            const working = head.add("Working copy", "Compare working copy to HEAD", () =>
              compare(false)
            );
            const staged_view = head.add("Staged", "Compare staged changes to HEAD", () =>
              compare(true)
            );
            working.button.ariaPressed = String(!staged);
            staged_view.button.ariaPressed = String(staged);
          }
          head.caption(diff.readonly ? "Read only" : "vs HEAD", muted, true);
          add_revert(head);
          return head;
        },
      };
      dispose = draw_code(parent, target, index.functions, editors, save, open, diff);
    }
    compare(false);
  }
  load();
  return () => dispose?.();
}
