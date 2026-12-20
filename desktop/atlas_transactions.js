import { lstat, mkdtemp, realpath, rename, rmdir } from "node:fs/promises";
import path from "node:path";

export class AtlasHistory {
  past = [];
  future = [];

  async dispose(trash) {
    const results = await Promise.allSettled(
      this.past.map((transaction) => transaction.dispose?.(trash))
    );
    const errors = results.filter((result) => result.status === "rejected");
    if (errors.length)
      throw new AggregateError(
        errors.map((result) => result.reason),
        "Atlas cleanup failed"
      );
  }

  async execute(transaction, confirm) {
    if (!(await transaction.redo(confirm))) return false;
    this.past.push(transaction);
    this.future.length = 0;
    return true;
  }

  async travel(direction, confirm) {
    const undo = direction === "undo";
    const from = undo ? this.past : this.future;
    const to = undo ? this.future : this.past;
    const transaction = from.at(-1);
    if (!transaction || !(await transaction[direction](confirm))) return false;
    to.push(from.pop());
    return true;
  }
}

async function check_parent(target) {
  const parent = path.dirname(target);
  if ((await realpath(parent)) !== parent) throw new Error(`Unsafe directory: ${parent}`);
}

export async function atlas_target(root, file) {
  const target = path.resolve(root, file);
  if (file === "") return root;
  if (!target.startsWith(root + path.sep)) throw new Error("Unsafe Atlas path.");
  await check_parent(target);
  await lstat(target);
  return target;
}

// Keep the original on the same volume, outside the checkout, until undo or window close.
export function deletion(root, file, directory, update) {
  const target = path.resolve(root, file);
  if (!target.startsWith(root + path.sep)) throw new Error("Unsafe Atlas path.");
  let original, storage;
  async function validate(item) {
    await check_parent(item);
    const info = await lstat(item, { bigint: true });
    if (directory !== info.isDirectory() || !(directory || info.isFile() || info.isSymbolicLink()))
      throw new Error(`Unexpected item type: ${file}`);
    original ??= info;
    if (
      info.dev !== original.dev ||
      info.ino !== original.ino ||
      (!directory && (info.mtimeNs !== original.mtimeNs || info.size !== original.size))
    )
      throw new Error(`Item changed on disk: ${file}`);
    return info;
  }
  return {
    label: `Delete ${path.basename(target)}`,
    async redo(confirm) {
      const before = await validate(target);
      if (!(await confirm(file, directory))) return false;
      storage = await mkdtemp(path.join(path.dirname(root), ".atlas-deleted-"));
      try {
        const latest = await validate(target);
        if (latest.ctimeNs !== before.ctimeNs)
          throw new Error(`Item changed during confirmation: ${file}`);
        await rename(target, path.join(storage, path.basename(target)));
      } catch (error) {
        await rmdir(storage);
        throw error;
      }
      update(false);
      return true;
    },
    async undo() {
      const backup = path.join(storage, path.basename(target));
      await validate(backup);
      await check_parent(target);
      try {
        await lstat(target);
        throw new Error(`Cannot restore ${file}: the path is occupied.`);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      await rename(backup, target);
      update(true);
      await rmdir(storage).catch(console.error);
      return true;
    },
    async dispose(trash) {
      await validate(path.join(storage, path.basename(target)));
      await trash(storage);
    },
  };
}
