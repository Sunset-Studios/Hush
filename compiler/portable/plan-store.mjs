// Main process only. Persist decisions, never shaders or device buffers.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { release, cpus } from "node:os";
import path from "node:path";
import { validate_report, cpuEligible } from "./tuning.mjs";

const limit = 16384;
export function planStore(project, backend, graphics, schema, shader) {
  if (!["webgpu", "vulkan"].includes(backend)) throw Error("Invalid backend");
  const file = path.join(project, ".hush", "gpu-plan-" + backend + ".json");
  // Bump when the specialization contract or timing policy changes.
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        2,
        backend,
        process.platform,
        process.arch,
        release(),
        cpus()[0]?.model,
        process.versions.electron,
        graphics,
        schema,
        shader,
      ])
    )
    .digest("hex");
  function checked(report, current) {
    if (typeof report.adapter !== "string" || !report.adapter.trim())
      throw Error("Missing GPU adapter");
    validate_report(
      report,
      current,
      true,
      graphics.draws?.[0]?.Particles?.traversals,
      cpuEligible(graphics.draws?.[0]?.Particles),
      graphics.draws?.[0]?.Particles?.pass_program
    );
    return report;
  }
  return {
    key,
    async load() {
      try {
        const input = await open(
          file,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
        );
        try {
          if (!(await input.stat()).isFile()) return null;
          const data = Buffer.alloc(limit + 1);
          const { bytesRead } = await input.read(data);
          if (bytesRead > limit) return null;
          const record = JSON.parse(data.toString("utf8", 0, bytesRead));
          if (record.key !== key) return null;
          const report = checked(record.report, record.current);
          if (record.reverted === true)
            return { ...report, reverted: true, winner: record.current };
          return report;
        } finally {
          await input.close();
        }
      } catch {
        return null;
      }
    },
    async save(report, current, reverted = false) {
      const data = JSON.stringify({ key, current, reverted, report: checked(report, current) });
      if (Buffer.byteLength(data) > limit) throw Error("GPU plan record too large");
      const temp = file + "." + randomUUID();
      try {
        await writeFile(temp, data, { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
    },
  };
}
