const result_limit = 25;

// Use the rarest adjacent character pair to narrow substring searches without scanning source text.
function lookup(nodes) {
  const entries = [];
  const pairs = new Map();
  for (const node of nodes) {
    const name = node.name.toLowerCase();
    const key =
      node.path?.toLowerCase() || (node.owner ? `${node.owner.toLowerCase()}.${name}` : name);
    const entry = { node, name, key };
    entries.push(entry);
    for (let i = 1; i < key.length; i++) {
      const pair = key.slice(i - 1, i + 1);
      let list = pairs.get(pair);
      if (!list) pairs.set(pair, (list = []));
      if (list.at(-1) !== entry) list.push(entry);
    }
  }
  return (query, ranks) => {
    let candidates = entries;
    for (let i = 1; i < query.length; i++) {
      const list = pairs.get(query.slice(i - 1, i + 1));
      if (!list) return;
      if (list.length < candidates.length) candidates = list;
    }
    for (const { node, name, key } of candidates) {
      if (!key.includes(query)) continue;
      const rank =
        name === query || key === query
          ? 0
          : name.startsWith(query) || key.startsWith(query)
            ? 1
            : 2;
      if (ranks[rank].length < result_limit) ranks[rank].push(node);
      if (ranks[0].length === result_limit || (!query && ranks[1].length === result_limit)) return;
    }
  };
}

export function atlas_search(
  tree,
  files,
  definitions = lookup(files.flatMap((file) => file.symbols ?? []))
) {
  const paths = lookup([...tree.directories.values(), ...files]);
  function search(input) {
    const text = input.trim().toLowerCase();
    const symbols_only = text.startsWith("@");
    const query = symbols_only ? text.slice(1).trimStart() : text;
    const ranks = [[], [], []];
    if (query || symbols_only) definitions(query, ranks);
    if (!symbols_only) paths(query, ranks);
    return ranks.flat().slice(0, result_limit);
  }
  return { search, definitions };
}

export const row_height = 52;
export const list_padding = 6;

export function result_at(x, y, width, count) {
  if (x < list_padding || x >= width - list_padding) return -1;
  const index = Math.floor((y - list_padding) / row_height);
  return index >= 0 && index < count ? index : -1;
}

export function reveal_result(index, scroll, height) {
  const top = index * row_height;
  return Math.max(0, Math.min(top, Math.max(scroll, top + row_height + 2 * list_padding - height)));
}
