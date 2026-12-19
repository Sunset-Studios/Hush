import { parser } from "@lezer/javascript";

const function_nodes = new Set([
  "FunctionDeclaration",
  "MethodDeclaration",
  "ArrowFunction",
  "FunctionExpression",
]);

function definition_binding(node, value) {
  if (node.name === "ClassDeclaration") return node.getChild("VariableDefinition");
  if (
    node.name !== "ClassExpression" &&
    node.name !== "ObjectExpression" &&
    node.name !== "CallExpression"
  )
    return;
  if (node.parent?.name !== "VariableDeclaration" || node.prevSibling?.name !== "Equals") return;
  if (
    node.name === "CallExpression" &&
    (value(node.firstChild) !== "Object.freeze" ||
      !node.getChild("ArgList")?.getChild("ObjectExpression"))
  )
    return;
  return node.parent
    .getChildren("VariableDefinition")
    .findLast((binding) => binding.to <= node.from);
}

// Resolve uses after traversal so later declarations and shadowing apply throughout a scope.
function reference_tracker(file, value, line_at) {
  let scope = { bindings: new Map() };
  const uses = [];
  file.definitions = new Map();
  function enter(node, owner) {
    if (
      function_nodes.has(node.name) ||
      node.name === "Block" ||
      (node.name === "Property" && node.getChild("ParamList"))
    ) {
      scope = { parent: scope, bindings: new Map(), end: node.to, kind: node.name };
    }
    if (node.name === "ImportDeclaration") {
      const path = value(node.getChild("String")).slice(1, -1);
      for (const binding of node.getChild("ImportGroup")?.getChildren("VariableDefinition") ?? []) {
        const name = value(
          binding.prevSibling?.name === "as" ? binding.prevSibling.prevSibling : binding
        );
        scope.bindings.set(value(binding), { path, name });
      }
      const binding = node.getChild("VariableDefinition");
      if (binding)
        scope.bindings.set(value(binding), {
          path,
          name: binding.prevSibling?.name === "as" ? "*" : "default",
        });
      return;
    }
    if (node.name === "VariableDefinition") {
      const target = node.parent?.name === "FunctionDeclaration" ? scope.parent : scope;
      if (
        target.bindings.get(value(node))?.offset !== node.from &&
        !["ImportDeclaration", "ImportGroup"].includes(node.parent?.name)
      )
        target.bindings.set(value(node), null);
    } else if (
      node.name === "VariableName" ||
      (node.name === "PropertyDefinition" && node.parent?.name === "Property" && !node.nextSibling)
    ) {
      if (["ImportGroup", "ExportGroup"].includes(node.parent?.name)) return;
      uses.push({
        owner,
        scope,
        name: value(node),
        line: line_at(node.from),
        member:
          node.parent?.name === "MemberExpression"
            ? value(node.parent.getChild("PropertyName"))
            : null,
      });
    }
  }
  function define(binding, target, node) {
    scope.bindings.set(target.name, { target, offset: binding.from });
    if (!scope.parent) {
      file.definitions.set(target.name, target);
      if (node.parent?.getChild("default")) file.definitions.set("default", target);
    }
  }
  function leave(node) {
    if (scope.end === node.to && scope.kind === node.name) scope = scope.parent;
  }
  function finish() {
    for (const use of uses) {
      let current = use.scope;
      while (current && !current.bindings.has(use.name)) current = current.parent;
      const binding = current?.bindings.get(use.name);
      if (!binding) continue;
      const name = binding.name === "*" ? use.member : binding.name;
      if (binding.target || name)
        use.owner.calls.push({ reference: binding, name, line: use.line });
    }
  }
  return { enter, define, leave, finish };
}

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
  file.symbols = [];
  const variables = new Map();
  const stack = [module];
  const classes = [];
  const locals = new Map();
  const value = (n) => (n ? text.slice(n.from, n.to) : "");
  const references = reference_tracker(file, value, line_at);

  function receiver_types(receiver, owner) {
    if (receiver === "this") return classes.at(-1)?.self;
    const field = receiver.startsWith("this.");
    if (!field && !/^[\w$]+$/.test(receiver)) return;
    if (!field && !locals.has(owner)) locals.set(owner, new Map());
    const bindings = field ? classes.at(-1)?.fields : locals.get(owner);
    if (!bindings) return;
    if (!bindings.has(receiver)) bindings.set(receiver, new Set());
    return bindings.get(receiver);
  }

  if (/\.[cm]?[jt]sx?$/i.test(file.path)) {
    const dialect = (/tsx?$/i.test(file.path) ? "ts " : "") + (/x$/i.test(file.path) ? "jsx" : "");
    parser
      .configure({ dialect: dialect.trim() })
      .parse(text)
      .iterate({
        enter(ref) {
          const node = ref.node;
          const owner = stack.at(-1);
          references.enter(node, owner);
          const parent = node.parent;
          if (
            node.name === "VariableDefinition" &&
            parent?.name === "VariableDeclaration" &&
            ["Script", "ExportDeclaration"].includes(parent.parent?.name)
          ) {
            const name = value(node);
            variables.set(name, {
              file,
              name,
              kind: parent.firstChild.name === "const" ? "const" : "variable",
              line: line_at(node.from),
            });
          } else if (
            node.name === "TypeDefinition" &&
            ["InterfaceDeclaration", "TypeAliasDeclaration", "EnumDeclaration"].includes(
              parent?.name
            )
          ) {
            file.symbols.push({
              file,
              name: value(node),
              kind: value(parent.firstChild),
              line: line_at(node.from),
            });
          } else if (
            node.name === "PropertyDefinition" &&
            parent?.name === "PropertyDeclaration" &&
            !parent.getChild("ArrowFunction") &&
            !parent.getChild("FunctionExpression")
          ) {
            file.symbols.push({
              file,
              name: value(node),
              kind: "field",
              owner: classes.at(-1)?.name,
              line: line_at(node.from),
            });
          }
          const binding = definition_binding(node, value);
          const is_class = node.name === "ClassDeclaration" || node.name === "ClassExpression";
          if (is_class) {
            const name = value(binding || node.getChild("VariableDefinition"));
            if (name) file.classes.push(name);
            classes.push({ name, self: new Set([name]), fields: new Map() });
          }
          if (node.name === "ImportDeclaration" || node.name === "ExportDeclaration") {
            const source = node.getChild("String");
            if (source)
              file.imports.push({ path: value(source).slice(1, -1), line: line_at(source.from) });
          }
          if (binding || function_nodes.has(node.name)) {
            const name = value(
              binding ||
                node.getChild("PropertyDefinition") ||
                node.getChild("VariableDefinition") ||
                (node.parent?.name !== "ArgList" && node.prevSibling?.prevSibling)
            );
            if (!/^[#$\w]+$/.test(name)) return;
            const method = node.name === "MethodDeclaration";
            const fn = {
              file,
              name,
              kind: binding ? (is_class ? "class" : "object") : "function",
              syntax: node.name,
              line: line_at(binding?.from ?? node.from),
              depth: (owner.depth ?? 0) + Number(owner !== module),
              method,
              owner: method ? classes.at(-1)?.name : owner !== module ? owner.name : null,
              end: node.to,
              end_line: line_at(node.to),
              calls: [],
              links: [],
              variables: [],
            };
            if (binding) references.define(binding, fn, node);
            if (owner === module && parent?.name === "VariableDeclaration") variables.delete(name);
            file.symbols.push(fn);
            stack.push(fn);
            file.functions.push(fn);
          } else if (node.name === "CallExpression") {
            const target = node.firstChild;
            const receiver = target?.name === "MemberExpression" ? value(target.firstChild) : "";
            if (target?.name === "VariableName" || target?.name === "MemberExpression")
              owner.calls.push({
                name: value(target.getChild("PropertyName") || target),
                types: receiver && receiver_types(receiver, owner),
                line: line_at(node.from),
              });
          } else if (node.name === "NewExpression") {
            const type = node.getChild("VariableName");
            const binding = node.prevSibling?.prevSibling;
            if (!type || node.prevSibling?.name !== "Equals" || !binding) return;
            const receiver =
              binding.name === "PropertyDefinition" ? `this.${value(binding)}` : value(binding);
            receiver_types(receiver, owner)?.add(value(type));
          } else if (node.name === "VariableDefinition") owner.variables.push(value(node));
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
          if (ref.name === "ClassDeclaration" || ref.name === "ClassExpression") classes.pop();
          references.leave(ref);
          if (stack.at(-1).end === ref.to && stack.at(-1).syntax === ref.name) stack.pop();
        },
      });
    file.symbols.push(...variables.values());
  } else if (/\.wgsl$/i.test(file.path)) {
    const declarations =
      /\/\/[^\n]*|\/\*[\s\S]*?\*\/|\b(fn|struct|alias|override|const)\s+([A-Za-z_]\w*)/g;
    for (const match of text.matchAll(declarations)) {
      if (match[1])
        file.symbols.push({ file, name: match[2], kind: match[1], line: line_at(match.index) });
    }
  }
  references.finish();
  if (!file.functions.length || module.calls.length) file.functions.unshift(module);
  for (const fn of file.functions)
    if (fn.calls.length > 1) fn.calls.sort((a, b) => a.line - b.line);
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

function resolve_imports(file, files) {
  return new Map(file.imports.map((item) => [item.path, resolve_path(file, item.path, files)]));
}

function resolve_calls(file, imports, connect) {
  const candidates = new Map();
  for (const other of new Set([file, ...imports.values()])) {
    if (!other) continue;
    for (const fn of other.functions) {
      if (fn.kind !== "function") continue;
      const names = [fn.name];
      if (fn.method) names.push(`${fn.owner}.${fn.name}`);
      for (const name of names) candidates.set(name, candidates.has(name) ? null : fn);
    }
  }
  for (const fn of file.functions)
    for (const call of fn.calls) {
      if (call.reference) {
        const to =
          call.reference.target ?? imports.get(call.reference.path)?.definitions?.get(call.name);
        if (to && to !== fn) connect(fn, to, call.line);
        continue;
      }
      if (call.types?.size) {
        for (const type of call.types) {
          const to = candidates.get(`${type}.${call.name}`);
          if (to && to !== fn) connect(fn, to, call.line);
        }
        continue;
      }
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
    if (!enclosing || fn.kind === "function")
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
    const imports = resolve_imports(source, files);
    if (source !== file && ![...imports.values()].includes(file)) continue;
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
    const imports = resolve_imports(file, files);
    for (const source of file.imports) {
      const to = imports.get(source.path);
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
    resolve_calls(file, imports, (fn, to, line) => fn.links.push({ to, line }));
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
