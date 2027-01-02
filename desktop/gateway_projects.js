import { stat } from "node:fs/promises";

async function missing(folder) {
  try {
    return !(await stat(folder)).isDirectory();
  } catch (error) {
    // A permission or I/O error is not evidence of deletion.
    return error.code === "ENOENT" || error.code === "ENOTDIR";
  }
}

export async function prune_projects(entries, home) {
  const checked = await Promise.all(
    entries.map(async (entry) => {
      if (entry.folder === home) return entry;
      if (await missing(entry.folder)) return null;
      if (entry.selected && (await missing(entry.selected))) return { folder: entry.folder };
      return entry;
    })
  );
  if (checked.every((entry, index) => entry === entries[index])) return entries;
  // Never silently redirect the active chat to another registered repository.
  if (!checked[0]) {
    const index = checked.findIndex((entry) => entry?.folder === home);
    checked[0] = checked[index];
    checked[index] = null;
  }
  return checked.filter(Boolean);
}
