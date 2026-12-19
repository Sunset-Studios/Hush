import { parser } from "@lezer/javascript";

function parse_file(file) {
  const text = file.text;
  const lines = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lines.push(i + 1);
  function line_at(offset) {
    let low = 0,
      high = lines.length;
    while (low + 1 < high) {
      const mid = (low + high) >> 1;
      if (lines[mid] <= offset) low = mid;
      else high = mid;
    }
    return low + 1;
  }
  file.complexity = lines.length;
  const module = { file, name: file.name, line: 1, calls: [], links: [], variables: [] };
  const stack = [module];
  if (/\.[cm]?[jt]sx?$/i.test(file.path)) {
    const dialect = (/tsx?$/i.test(file.path) ? "ts " : "") + (/x$/i.test(file.path) ? "jsx" : "");
    parser
      .configure({ dialect: dialect.trim() })
      .parse(text)
      .iterate({
        enter(ref) {
          const node = ref.node;
          const value = (n) => (n ? text.slice(n.from, n.to) : "");
          const owner = stack.at(-1);
          if (node.name === "ImportDeclaration" || node.name === "ExportDeclaration") {
            const source = node.getChild("String");
            if (source)
              file.imports.push({ path: value(source).slice(1, -1), line: line_at(source.from) });
          }
          if (
            [
              "FunctionDeclaration",
              "MethodDeclaration",
              "ArrowFunction",
              "FunctionExpression",
            ].includes(node.name)
          ) {
            const name = value(
              node.getChild("PropertyDefinition") ||
                node.getChild("VariableDefinition") ||
                node.prevSibling?.prevSibling
            );
            if (!/^[#$\w]+$/.test(name)) return;
            const method = node.name === "MethodDeclaration";
            const fn = {
              file,
              name,
              line: line_at(node.from),
              depth: (owner.depth ?? 0) + Number(owner !== module) + Number(method),
              owner: method
                ? value(node.parent?.parent?.getChild("VariableDefinition"))
                : owner !== module
                  ? owner.name
                  : null,
              end: node.to,
              end_line: line_at(node.to),
              calls: [],
              links: [],
              variables: [],
            };
            stack.push(fn);
            file.functions.push(fn);
          } else if (node.name === "CallExpression") {
            const target = node.firstChild;
            if (target?.name === "VariableName" || target?.name === "MemberExpression")
              owner.calls.push({
                name: value(target.getChild("PropertyName") || target),
                line: line_at(node.from),
              });
          } else if (node.name === "VariableDefinition") owner.variables.push(value(node));
          else if (node.name === "ClassDeclaration")
            file.classes.push(value(node.getChild("VariableDefinition")));
          else if (
            [
              "IfStatement",
              "SwitchCase",
              "ForStatement",
              "WhileStatement",
              "ConditionalExpression",
            ].includes(node.name)
          )
            file.complexity += 8;
        },
        leave(ref) {
          if (
            stack.length > 1 &&
            stack.at(-1).end === ref.to &&
            [
              "FunctionDeclaration",
              "MethodDeclaration",
              "ArrowFunction",
              "FunctionExpression",
            ].includes(ref.name)
          )
            stack.pop();
        },
      });
  }
  if (!file.functions.length || module.calls.length) file.functions.unshift(module);
}

function resolve_path(file, source, files) {
  if (!source.startsWith(".")) return;
  const parts = file.path.split("/");
  parts.pop();
  for (const part of source.split("/")) {
    if (part === "..") parts.pop();
    else if (part !== ".") parts.push(part);
  }
  for (const suffix of ["", ".js", ".ts", ".tsx", ".jsx", "/index.js", "/index.ts"]) {
    const target = files.get(parts.join("/") + suffix);
    if (target) return target;
  }
}

function resolve_calls(file, imports, connect) {
  const candidates = new Map();
  for (const other of [file, ...imports])
    for (const fn of other.functions) candidates.set(fn.name, candidates.has(fn.name) ? null : fn);
  for (const fn of file.functions)
    for (const call of fn.calls) {
      const to = candidates.get(call.name);
      if (to && to !== fn) connect(fn, to, call.line);
    }
}

export function function_at_line(file, line) {
  return (
    file.functions.findLast((fn) => fn.line <= line && line <= fn.end_line) ??
    file.functions.find((fn) => !fn.end_line && fn.links.length) ??
    file.functions.find((fn) => fn.line > line) ??
    file.functions.at(-1)
  );
}

function add_caller(callers, to, fn, line) {
  if (!callers.has(to)) callers.set(to, new Map());
  const incoming = callers.get(to);
  if (!incoming.has(fn)) incoming.set(fn, line);
}

export function file_callers(file, functions) {
  const callers = new Map();
  for (const fn of functions)
    for (const { to, line } of fn.links) if (to.file === file) add_caller(callers, to, fn, line);
  return callers;
}

export function visible_neighbors(file, callers, lines) {
  const incoming = new Map(),
    outgoing = new Map();
  const first = lines.keys().next().value;
  function add(side, other, anchor, line) {
    if (!side.has(other)) side.set(other, { line, anchors: new Set() });
    side.get(other).anchors.add(anchor);
  }
  for (const fn of file.functions) {
    const enclosing = fn.line < first && first <= fn.end_line;
    if (fn.end_line && !enclosing && !lines.has(fn.line)) continue;
    for (const [other, line] of callers.get(fn) ?? [])
      add(incoming, other, enclosing ? first : fn.line, line);
    for (const { to, line } of fn.links) if (lines.has(line)) add(outgoing, to, line, to.line);
  }
  return { incoming, outgoing };
}

// Resolve a single revision against the checkout without mutating its indexed call graph.
export function revision_graph(index, path, text) {
  const files = new Map(index.files.map((file) => [file.path, file]));
  const file = {
    path,
    name: path.split("/").at(-1),
    text,
    functions: [],
    imports: [],
    classes: [],
  };
  parse_file(file);
  files.set(path, file);
  const callers = new Map();
  for (const source of files.values()) {
    if (!source.imports || (source !== file && !source.imports.length)) continue;
    const imports = source.imports
      .map((item) => resolve_path(source, item.path, files))
      .filter(Boolean);
    if (source !== file && !imports.includes(file)) continue;
    resolve_calls(source, imports, (fn, to, line) => {
      if (source === file) fn.links.push({ to, line });
      if (to.file === file) add_caller(callers, to, fn, line);
    });
  }
  return { file, callers };
}

export function index_sources(sources, paths = []) {
  const groups = new Map(),
    files = new Map(),
    functions = [];
  for (const [path, text] of sources) {
    const parts = path.split("/");
    const key = parts.length === 1 ? "Root" : parts[0];
    if (!groups.has(key)) groups.set(key, { name: key, files: [], links: [] });
    const group = groups.get(key);
    const file = {
      path,
      text,
      name: parts.at(-1),
      group,
      functions: [],
      imports: [],
      dependents: new Set(),
      links: [],
      classes: [],
    };
    parse_file(file);
    group.files.push(file);
    files.set(path, file);
    functions.push(...file.functions);
  }
  for (const path of paths) {
    if (!files.has(path))
      files.set(path, {
        path,
        name: path.split("/").at(-1),
        preview: true,
        functions: [],
        dependents: new Set(),
        links: [],
      });
  }
  for (const file of files.values()) {
    if (file.preview) continue;
    for (const source of file.imports) {
      const to = resolve_path(file, source.path, files);
      if (!to) continue;
      file.links.push({ to, line: source.line });
      to.dependents.add(file);
      if (
        to.group &&
        to.group !== file.group &&
        !file.group.links.some((edge) => edge.to === to.group)
      )
        file.group.links.push({ to: to.group });
    }
    resolve_calls(
      file,
      file.links.map((edge) => edge.to),
      (fn, to, line) => fn.links.push({ to, line })
    );
  }
  for (const group of groups.values()) group.files.sort((a, b) => b.complexity - a.complexity);
  return {
    groups: [...groups.values()].sort((a, b) => b.files.length - a.files.length),
    files: [...files.values()],
    functions,
  };
}

export function filesystem_tree(files, name, folders = []) {
  const root = { name, path: "", children: [] };
  const directories = new Map([["", root]]);
  function directory(parts) {
    let parent = root;
    for (const part of parts) {
      const path = parent.path ? `${parent.path}/${part}` : part;
      if (!directories.has(path)) {
        const dir = { name: part, path, parent, children: [] };
        parent.children.push(dir);
        directories.set(path, dir);
      }
      parent = directories.get(path);
    }
    return parent;
  }
  for (const folder of folders) if (folder) directory(folder.split("/"));
  for (const file of files) {
    const parent = directory(file.path.split("/").slice(0, -1));
    parent.children.push(file);
    file.parent = parent;
  }
  for (const dir of directories.values()) {
    dir.children.sort(
      (a, b) => Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name)
    );
  }
  return { root, directories };
}
