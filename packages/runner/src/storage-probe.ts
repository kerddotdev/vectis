import { fileURLToPath } from "node:url";
import { VectisError } from "../../protocol/src/index.js";
import { runProcess } from "./process.js";

const WORKING_RESERVE_BYTES = 20 * 1024 ** 3;
const gib = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);

export async function probeStorage(
  source: string,
  directory: string,
  signal?: AbortSignal,
  options: { createDirectory?: boolean; instanceId?: string } = {},
) {
  const worker = fileURLToPath(
    new URL(
      import.meta.url.endsWith(".ts") ? "./storage-probe-worker.ts" : "./storage-probe-worker.js",
      import.meta.url,
    ),
  );
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(5000);
  let diagnostics = "";
  let freeBytes: number;
  try {
    const output = await runProcess(
      process.execPath,
      [worker, source, directory, options.createDirectory ? "create" : "existing"],
      signal ? AbortSignal.any([signal, deadline]) : deadline,
      (chunk) => {
        diagnostics = (diagnostics + chunk).slice(-4096);
      },
    );
    freeBytes = Number(output);
    if (!output.trim() || !Number.isFinite(freeBytes) || freeBytes < 0)
      throw new Error("Storage probe did not confirm free space.");
  } catch {
    signal?.throwIfAborted();
    const timedOut = deadline.aborted;
    const failure = [...diagnostics.matchAll(/^errno ([a-z]+) ([A-Z0-9_]+)$/gm)].at(-1);
    const lastStep = [...diagnostics.matchAll(/^step ([a-z]+)$/gm)].at(-1)?.[1];
    process.stdout.write(
      `${JSON.stringify({
        event: "storage.probe_failed",
        at: new Date().toISOString(),
        instanceId: options.instanceId,
        elapsedMs: Math.round(performance.now() - startedAt),
        timedOut,
        lastStep,
        failedStep: failure?.[1],
        errno: failure?.[2],
      })}\n`,
    );
    if (timedOut)
      throw new VectisError(
        "storage_probe_timeout",
        "The background storage check timed out. No VM was started.",
        "Inspect service.log for the last storage check step. Verify the volume is responsive, then retry.",
      );
    throw new VectisError(
      "storage_access_required",
      "The background runtime could not verify image and storage access. No VM was started.",
      "Connect the volume and allow Vectis Runtime access in macOS System Settings > Privacy & Security > Files and Folders, or select accessible storage. Then retry the operation.",
    );
  }
  if (freeBytes < WORKING_RESERVE_BYTES)
    throw new VectisError(
      "storage_headroom",
      `Only ${gib(freeBytes)} GiB is free at ${directory}; starting a VM needs at least ${gib(WORKING_RESERVE_BYTES)} GiB. No VM was started.`,
      "Free space or use environment configure --storage-path to select another volume, then retry.",
    );
}
