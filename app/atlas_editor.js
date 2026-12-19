import {
  file_callers,
  function_at_line,
  revision_graph,
  visible_neighbors,
} from "./atlas_index.js";
import { unifiedMergeView, getChunks, goToNextChunk, goToPreviousChunk } from "@codemirror/merge";
import { basicSetup } from "codemirror";
import { BlockType, EditorView } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { oneDark } from "@codemirror/theme-one-dark";
import { javascript } from "@codemirror/lang-javascript";
import { button, draw_revert_icon, element } from "./atlas_graph.js";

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

export function create_editors(dirty_changed) {
  const drafts = new Map(),
    views = new Map();
  function update_draft(file, text) {
    if (text === file.text) drafts.delete(file.path);
    else drafts.set(file.path, { text, original: file.text });
    dirty_changed();
  }
  function clear() {
    for (const view of views.values()) view.destroy();
    views.clear();
  }
  function mount(parent, fn, save, close, options = {}) {
    const file = fn.file;
    const { readonly, diff } = options;
    const text = readonly ? file.text : (drafts.get(file.path)?.text ?? file.text);
    const card = element(parent, "article", "source");
    const head = element(card, "div", "bar");
    const title = element(head, "strong", "", fn.name);
    element(head, "span", "grow", file.path);
    if (options.toggle_calls) {
      const toggle = button(
        head,
        "Call graph",
        "Show calls and class or object references",
        options.toggle_calls
      );
      toggle.ariaPressed = String(options.show_calls);
    }
    const save_button =
      !readonly && button(head, "Save", "Save file (Ctrl / Cmd S)", () => save(file));
    if (close) button(head, "×", "Collapse editor", close);
    const extensions = editor_extensions(file.path, text);
    if (readonly) extensions.push(EditorState.readOnly.of(true));
    if (diff) {
      if (diff.removed) card.classList.add("removed");
      else
        extensions.push(
          unifiedMergeView({
            original: diff.original,
            mergeControls: false,
            diffConfig: { scanLimit: 1000, timeout: 250 },
          })
        );
    }
    const update_label = () =>
      save_button && (save_button.textContent = drafts.has(file.path) ? "● Save" : "Saved");
    update_label();
    let syncing = false;
    extensions.push(
      EditorView.updateListener.of((update) => {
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
        for (const [other, view] of views) {
          if (other.file !== file) continue;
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
    view.title_element = title;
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
  return { drafts, views, clear, mount, show_calls: false };
}

function visible_lines(view) {
  const box = view.scrollDOM.getBoundingClientRect();
  const offset = view.documentTop;
  const top = box.top - offset;
  const bottom = top + view.scrollDOM.clientHeight;
  const lines = new Map();
  function include(block) {
    if (block.bottom <= top || block.top >= bottom) return;
    if (Array.isArray(block.type)) block.type.forEach(include);
    else if (block.type === BlockType.Text) {
      const center = (Math.max(top, block.top) + Math.min(bottom, block.bottom)) / 2;
      lines.set(view.state.doc.lineAt(block.from).number, offset + center);
    }
  }
  view.viewportLineBlocks.forEach(include);
  return lines;
}

export function draw_code(parent, fn, functions, editors, save, open, diff) {
  const left = element(parent, "div", "neighbors");
  const middle = element(parent, "div", "center");
  const right = element(parent, "div", "neighbors");
  element(left, "small", "", "↳   CALLERS / USED BY");
  element(right, "small", "", "↗   CALLEES / USES");
  let callers = diff?.callers;
  const left_cards = new Map(),
    right_cards = new Map();
  let frame;
  function refresh() {
    if (!frame)
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!parent.contains(main.dom)) return;
        const lines = visible_lines(main);
        const cursor = main.state.doc.lineAt(main.state.selection.main.head).number;
        const line = lines.has(cursor) ? cursor : lines.keys().next().value;
        const title = (line && function_at_line(fn.file, line)?.name) || fn.file.name;
        if (main.title_element.textContent !== title) main.title_element.textContent = title;
        if (!editors.show_calls && !left.offsetWidth) return;
        callers ??= file_callers(fn.file, functions);
        const { incoming, outgoing } = visible_neighbors(fn.file, callers, lines);
        reconcile(left, left_cards, incoming);
        reconcile(right, right_cards, outgoing);
        wire(lines);
      });
  }
  if (diff) diff.toolbar(middle);
  left.inert = right.inert = !editors.show_calls;
  const main = editors.mount(middle, fn, save, null, {
    readonly: diff?.readonly,
    diff,
    refresh,
    show_calls: editors.show_calls,
    toggle_calls(event) {
      editors.show_calls = !editors.show_calls;
      event.currentTarget.ariaPressed = String(editors.show_calls);
      left.inert = right.inert = !editors.show_calls;
      refresh();
    },
  });
  if (diff) diff.view = main;
  const paths = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  paths.classList.add("wires");
  parent.append(paths);

  function wire(lines) {
    const origin = parent.getBoundingClientRect();
    const box = main.dom.getBoundingClientRect();
    for (const column of [left, right]) {
      const incoming = column === left;
      const cards = incoming ? left_cards : right_cards;
      const bounds = column.getBoundingClientRect();
      const remaining = column.scrollHeight - column.clientHeight - column.scrollTop;
      const fade_top = Math.min(48, Math.max(0, column.scrollTop));
      const fade_bottom = Math.min(48, Math.max(0, remaining));
      column.style.setProperty("--fade-top", `${fade_top}px`);
      column.style.setProperty("--fade-bottom", `${fade_bottom}px`);
      const x = (incoming ? box.left : box.right) - origin.left;
      for (const { card, anchors, path } of cards.values()) {
        const target = card.getBoundingClientRect();
        const anchor = target.top + 32;
        if (anchor <= bounds.top || anchor >= bounds.bottom) {
          path.removeAttribute("d");
          continue;
        }
        const visibility = Math.min(
          1,
          (anchor - bounds.top) / Math.max(1, fade_top),
          (bounds.bottom - anchor) / Math.max(1, fade_bottom)
        );
        path.style.opacity = visibility;
        const tx = (incoming ? target.right : target.left) - origin.left,
          ty = anchor - origin.top,
          mid = (x + tx) / 2;
        let curves = "";
        for (const line of anchors) {
          const y = lines.get(line) - origin.top;
          curves += `M${x} ${y} C${mid} ${y} ${mid} ${ty} ${tx} ${ty}`;
        }
        path.setAttribute("d", curves);
      }
    }
  }
  function remove_editor(card, other) {
    if (!card.classList.contains("expanded")) return;
    editors.views.get(other)?.destroy();
    editors.views.delete(other);
  }
  function neighbor(column, other, entry) {
    const card = element(column, "div", "neighbor");
    entry.card = card;
    const path = document.createElementNS(paths.namespaceURI, "path");
    entry.path = path;
    paths.append(path);
    function highlight() {
      path.classList.toggle("highlight", card.matches(":hover, :focus-within"));
    }
    card.onmouseenter = card.onmouseleave = highlight;
    card.addEventListener("focusin", highlight);
    card.addEventListener("focusout", highlight);
    function collapse() {
      if (card.classList.contains("expanded")) refresh();
      remove_editor(card, other);
      card.replaceChildren();
      card.classList.remove("expanded");
      const local = other === fn || (diff && other.file === fn.file);
      const label =
        other.kind === "class" || other.kind === "object"
          ? `${other.kind} ${other.name}`
          : other.name;
      const link = button(card, label, other.file.path, () => {
        if (!local) return open(other);
        const anchor = main.state.doc.line(Math.min(other.line, main.state.doc.lines)).from;
        main.dispatch({
          selection: { anchor },
          effects: EditorView.scrollIntoView(anchor, { y: "center" }),
        });
        main.focus();
      });
      entry.label = element(link, "small", "", `${other.file.name}:${entry.line}`);
      if (other !== fn)
        button(card, "+", "Expand alongside", () => {
          if (editors.views.has(other)) return;
          card.replaceChildren();
          card.classList.add("expanded");
          editors.mount(card, other, save, collapse, { readonly: local && diff?.readonly });
          refresh();
        });
    }
    collapse();
  }
  function reconcile(column, cards, visible) {
    for (const [other, { card, path }] of cards) {
      if (visible.has(other)) continue;
      remove_editor(card, other);
      card.remove();
      path.remove();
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
          entry.label.textContent = `${other.file.name}:${entry.line}`;
        }
      }
    }
  }
  refresh();
  for (const item of [left, right, main.scrollDOM]) item.onscroll = refresh;
  const observer = new ResizeObserver(refresh);
  observer.observe(main.dom);
  return () => {
    cancelAnimationFrame(frame);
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
      const discard = button(
        head,
        "",
        "Revert file: discard all changes to this file",
        () => revert(file, data.version),
        "discard"
      );
      discard.setAttribute("aria-label", "Revert file");
      draw_revert_icon(discard);
      discard.disabled = !data.version;
    }
    const draft = editors.drafts.get(file.path);
    if (data.error || (draft && draft.original !== data.working)) {
      loading.textContent =
        data.error || "File changed on disk. Your unsaved draft has been retained.";
      const working = index.files.find((entry) => entry.path === file.path);
      if (working?.preview && !data.deleted)
        button(loading, "Open file", "Open working copy in Filesystem", () => open(working));
      add_revert(loading);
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
          const head = element(middle, "div", "bar diff-tools");
          if (!removed) {
            button(head, "↑", "Previous change", () => goToPreviousChunk(diff.view));
            button(head, "↓", "Next change", () => goToNextChunk(diff.view));
          }
          element(head, "span", file.status, file.status);
          if (data.staged !== undefined) {
            button(
              head,
              "Working copy",
              "Compare working copy to HEAD",
              () => compare(false),
              staged ? "" : "active"
            );
            button(
              head,
              "Staged",
              "Compare staged changes to HEAD",
              () => compare(true),
              staged ? "active" : ""
            );
          }
          element(head, "span", "grow", diff.readonly ? "Read only" : "vs HEAD");
          add_revert(head);
        },
      };
      dispose = draw_code(parent, target, index.functions, editors, save, open, diff);
    }
    compare(false);
  }
  load();
  return () => dispose?.();
}
