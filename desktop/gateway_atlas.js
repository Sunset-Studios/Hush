import { randomUUID, createHash } from "node:crypto";
import { open, readdir, readlink, realpath, lstat, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { AtlasHistory, atlas_target, deletion } from "./atlas_transactions.js";
import {
  project_files,
  skippable_discovery_error,
  current_branch,
  checkout_changes,
  checkout_versions,
  checkout_blob,
  restore_file,
} from "./gateway_git.js";

const limit = 512 * 1024;
async function source_handle(root, file, write = false) {
  const target = path.resolve(root, file);
  if (
    !target.startsWith(root + path.sep) ||
    (await realpath(target)) !== target ||
    !(await lstat(target)).isFile()
  )
    throw new Error(`Unsafe source: ${file}`);
  const handle = await open(target, write ? "r+" : "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || (!write && info.size > limit))
      throw new Error(`Unsupported source: ${file}`);
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function inventory(root) {
  const paths = new Set();
  const directories = new Set([""]);
  const errors = new Set();
  for (const dir of directories) {
    const target = path.resolve(root, dir);
    try {
      if ((await realpath(target)) !== target) throw new Error(`Directory changed: ${dir}`);
      for (const entry of await readdir(target, { withFileTypes: true })) {
        const file = dir ? `${dir}/${entry.name}` : entry.name;
        if (entry.isDirectory()) directories.add(file);
        else paths.add(file);
      }
    } catch (error) {
      if (!dir || !skippable_discovery_error(error)) throw error;
      errors.add(error.message);
    }
  }
  return { paths, directories, errors };
}

async function read_text(handle, size) {
  const decoder = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
  const buffer = Buffer.alloc(Math.min(size, 65536));
  const parts = [];
  for (let offset = 0; offset < size;) {
    const { bytesRead } = await handle.read(
      buffer,
      0,
      Math.min(buffer.length, size - offset),
      offset
    );
    if (!bytesRead) throw new Error("File changed while opening.");
    offset += bytesRead;
    const bytes = buffer.subarray(0, bytesRead);
    if (bytes.includes(0)) return null;
    try {
      parts.push(decoder.decode(bytes, { stream: offset < size }));
    } catch (error) {
      if (error.code === "ERR_ENCODING_INVALID_ENCODED_DATA") return null;
      throw error;
    }
  }
  return parts.join("");
}

async function preview(root, file, offset, edit = false) {
  const target = path.resolve(root, file);
  if (
    !target.startsWith(root + path.sep) ||
    (await realpath(path.dirname(target))) !== path.dirname(target)
  )
    throw new Error(`Unsafe preview: ${file}`);
  const info = await lstat(target);
  if (info.isSymbolicLink()) return { link: await readlink(target) };
  if (!info.isFile() || (await realpath(target)) !== target)
    throw new Error(`Not a regular file: ${file}`);
  const handle = await open(target, "r");
  try {
    const { size, ino, dev } = await handle.stat();
    if (ino !== info.ino || dev !== info.dev) throw new Error(`File changed: ${file}`);
    if (edit && info.nlink === 1) {
      const text = await read_text(handle, size);
      if (text !== null) return { text };
    }
    const image =
      offset === 0 &&
      size <= 16 * 1024 * 1024 &&
      /\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(file);
    const buffer = Buffer.alloc(Math.min(size, image ? size : 65536));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    return { size, image, bytes: buffer.subarray(0, bytesRead) };
  } finally {
    await handle.close();
  }
}

function decode(bytes) {
  if (!bytes) throw new Error("File exceeds the 512 KiB diff limit.");
  if (bytes.includes(0)) throw new Error("Binary file - no text comparison available.");
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

async function read_source(root, file) {
  const handle = await source_handle(root, file);
  try {
    return decode(await handle.readFile());
  } finally {
    await handle.close();
  }
}

function indexable(file) {
  return (
    /\.(?:[cm]?[jt]sx?|wgsl|css|py|rs|c|cpp|h|go)$/i.test(file) &&
    !file.split("/").some((part) => part.startsWith(".") || part === "node_modules")
  );
}

function filesystem_actions(root, branch, paths, directories, sources, extra_sources) {
  const history = new AtlasHistory();
  function item(file) {
    const directory = directories.has(file);
    const exists = directory || paths.has(file);
    return {
      directory,
      exists,
      deletable: exists && !!file && !file.split("/").some((part) => part.toLowerCase() === ".git"),
      undo: history.past.at(-1)?.label,
      redo: history.future.at(-1)?.label,
    };
  }
  return {
    item,
    async reveal(file) {
      if (!item(file).exists) throw new Error("Invalid Atlas item.");
      return atlas_target(root, file);
    },
    async perform(action, file, confirm) {
      if ((await current_branch(root)) !== branch) throw new Error("Branch changed. Reopen Atlas.");
      if (action === "undo" || action === "redo") return history.travel(action, confirm);
      const { directory, deletable } = item(file);
      if (action !== "delete" || !deletable) throw new Error("Invalid deletion request.");
      const matches = (name) => name === file || (directory && name.startsWith(file + "/"));
      const files = directory ? [...paths].filter(matches) : [file];
      const folders = directory ? [...directories].filter(matches) : [];
      const removed = new Map();
      function update(restore) {
        for (const name of folders) restore ? directories.add(name) : directories.delete(name);
        for (const name of files) {
          if (restore) {
            paths.add(name);
            const saved = removed.get(name);
            if (saved) saved.map.set(name, saved.value);
          } else {
            paths.delete(name);
            const map = sources.has(name) ? sources : extra_sources;
            if (map.has(name)) removed.set(name, { map, value: map.get(name) });
            map.delete(name);
          }
        }
      }
      return history.execute(deletion(root, file, directory, update), confirm);
    },
    async dispose(trash) {
      await history.dispose(trash);
    },
  };
}

export async function atlas_project(project) {
  const root = await realpath(project);
  const branch = await current_branch(root);
  const { paths, directories, errors } = await inventory(root);
  const sources = new Map();
  let skipped = 0,
    total = 0;
  for (const file of await project_files(root, (message) => errors.add(message))) {
    if (!paths.has(file) || !indexable(file)) continue;
    if (total >= 24 * 1024 * 1024 || sources.size >= 3000) {
      skipped++;
      continue;
    }
    try {
      const text = await read_source(root, file);
      sources.set(file, text);
      total += text.length;
    } catch (error) {
      if (skippable_discovery_error(error)) errors.add(error.message);
      else if (error.code && error.code !== "ERR_ENCODING_INVALID_ENCODED_DATA") throw error;
      skipped++;
    }
  }
  async function changes() {
    if (!branch || (await current_branch(root)) !== branch)
      throw new Error("Branch unavailable or changed. Reopen Atlas.");
    return checkout_changes(root);
  }
  const extra_sources = new Map();
  const digest = (text) => createHash("sha256").update(text).digest("hex");
  async function revision(file, current) {
    const flags = (current ?? (await changes())).get(file);
    if (!flags) throw new Error("File no longer changed. Refresh Changes.");
    const target = path.resolve(root, file);
    if (!target.startsWith(root + path.sep)) throw new Error("Unsafe path");
    let info;
    try {
      info = await lstat(target);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (
      info &&
      (!(info.isFile() || info.isSymbolicLink()) ||
        (await realpath(path.dirname(target))) !== path.dirname(target))
    )
      throw new Error("Cannot review a directory or submodule as a file.");
    const versions = await checkout_versions(root, file, flags);
    const version = createHash("sha256")
      .update(
        JSON.stringify([file, flags, versions, info?.ino, info?.size, info?.ctimeMs, info?.mtimeMs])
      )
      .digest("hex");
    return { ...versions, version, info, target };
  }
  async function restore(file, state) {
    if (state.head || state.index) await restore_file(root, file, !state.head);
    else await unlink(state.target);
    extra_sources.delete(file);
    sources.delete(file);
    if (!state.head) paths.delete(file);
    else {
      paths.add(file);
      for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir))
        directories.add(dir);
      if (indexable(file)) {
        try {
          sources.set(file, await read_source(root, file));
        } catch (error) {
          skipped++;
          errors.add(error.message);
        }
      }
    }
  }
  async function experiment(files) {
    const current = await changes();
    if (
      current.size !== files.length ||
      new Set(files).size !== current.size ||
      files.some((file) => !current.has(file))
    )
      throw new Error("Changes are stale. Refresh Changes.");
    const states = new Map();
    for (const file of current.keys()) {
      const state = await revision(file, current);
      if (state.conflict) throw new Error("Resolve merge conflicts in Git before reverting.");
      states.set(file, state);
    }
    return states;
  }
  const actions = filesystem_actions(root, branch, paths, directories, sources, extra_sources);
  let saving = false,
    transaction;
  return {
    item: actions.item,
    reveal: actions.reveal,
    async dispose(trash) {
      try {
        await transaction;
      } finally {
        await actions.dispose(trash);
      }
    },
    async transact(action, file, confirm) {
      if (saving) throw new Error("Wait for the pending filesystem operation.");
      saving = true;
      try {
        transaction = actions.perform(action, file, confirm);
        return await transaction;
      } finally {
        transaction = null;
        saving = false;
      }
    },
    get snapshot() {
      return {
        name: path.basename(root),
        branch,
        skipped,
        paths: [...paths],
        directories: [...directories],
        errors: [...errors],
        files: [...sources],
      };
    },
    async changes() {
      return Array.from(await changes(), ([path, flags]) => ({
        path,
        status:
          flags.length > 2
            ? "Modified"
            : flags.includes("U")
              ? "Conflict"
              : flags.includes("D")
                ? "Deleted"
                : /[A?]/.test(flags)
                  ? "Added"
                  : "Modified",
      }));
    },
    async diff(file) {
      const { head, index, staged, conflict, version, info } = await revision(file);
      if (conflict)
        return { error: "Resolve this merge conflict in Git before reviewing the file." };
      const result = { version, added: !head, deleted: !info };
      try {
        if (info?.isSymbolicLink()) throw new Error("Symbolic link - editing unavailable.");
        if (info?.size > limit) throw new Error("File exceeds the 512 KiB diff limit.");
        result.original = decode(await checkout_blob(root, head, limit));
        if (staged) result.staged = decode(await checkout_blob(root, index, limit));
        result.working = info ? await read_source(root, file) : "";
        if (info && sources.has(file) && sources.get(file) !== result.working)
          throw new Error("File changed on disk. Reopen Atlas before editing.");
        if (info && !sources.has(file)) extra_sources.set(file, digest(result.working));
      } catch (error) {
        result.error = error.message;
      }
      return result;
    },
    async revert_experiment(files, confirm) {
      if (saving) throw new Error("Wait for the pending filesystem operation.");
      saving = true;
      try {
        const states = await experiment(files);
        if (!states.size || !(await confirm(states.size))) return false;
        const latest = await experiment(files);
        for (const [file, state] of states) {
          if (latest.get(file).version !== state.version)
            throw new Error(`${file} changed during confirmation. Refresh Changes.`);
        }
        for (const [file, state] of states) await restore(file, state);
        return true;
      } finally {
        saving = false;
      }
    },
    async revert(file, version, confirm) {
      if (saving) throw new Error("Wait for the pending save.");
      saving = true;
      try {
        const state = await revision(file);
        if (state.conflict || state.version !== version)
          throw new Error("Change is stale. Refresh Changes.");
        if (!(await confirm(!state.head))) return false;
        if ((await revision(file)).version !== version)
          throw new Error("File changed during confirmation. Refresh Changes.");
        await restore(file, state);
        return true;
      } finally {
        saving = false;
      }
    },
    async open(file) {
      if (!paths.has(file)) throw new Error("Invalid file request");
      const result = await preview(root, file, 0, true);
      if (result.text !== undefined && !sources.has(file))
        extra_sources.set(file, digest(result.text));
      return result;
    },
    async preview(file, offset = 0) {
      if (!paths.has(file) || !Number.isSafeInteger(offset) || offset < 0)
        throw new Error("Invalid preview request");
      return preview(root, file, offset);
    },
    async save(file, text) {
      const baseline = sources.has(file) ? sources : extra_sources;
      if (saving || !baseline.has(file) || typeof text !== "string" || text.includes("\0"))
        throw new Error("Cannot save this source. Check file contents and pending saves.");
      saving = true;
      try {
        if ((await current_branch(root)) !== branch)
          throw new Error("Branch changed. Reopen Atlas.");
        const handle = await source_handle(root, file, true);
        try {
          const disk = await handle.readFile();
          const matches =
            baseline === sources
              ? disk.equals(Buffer.from(sources.get(file)))
              : digest(disk) === extra_sources.get(file);
          if (!matches) throw new Error(`${file} changed on disk. Reopen Atlas before saving.`);
          const target = path.resolve(root, file);
          const temp = path.join(path.dirname(target), `.atlas-${randomUUID()}`);
          const mode = (await handle.stat()).mode & 0o777;
          const staging = await open(temp, "wx", 0o600);
          try {
            try {
              await staging.writeFile(text);
              await staging.chmod(mode);
            } finally {
              await staging.close();
            }
            const latest = await lstat(target),
              original = await handle.stat();
            if (latest.ino !== original.ino || latest.dev !== original.dev)
              throw new Error(`${file} was replaced during save.`);
            await rename(temp, target);
          } catch (error) {
            await unlink(temp);
            throw error;
          }
          if (baseline === sources && Buffer.byteLength(text) > limit) {
            sources.delete(file);
            skipped++;
          }
          if (sources.has(file)) sources.set(file, text);
          else extra_sources.set(file, digest(text));
        } finally {
          await handle.close();
        }
      } finally {
        saving = false;
      }
    },
  };
}
