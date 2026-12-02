import { createSerialLog } from "./serial-log.js";
import type { CacheDisk } from "./cache-volume.js";
import { validateEnvironmentEgress } from "./environment-network.js";
import { windowsVmArguments } from "./windows-arguments.js";
import { spawn, type ChildProcess } from "node:child_process";
import { constants } from "node:fs";
import {
  access,
  copyFile,
  cp,
  mkdir,
  rm,
  stat,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { Schema } from "effect";
import { cpus, totalmem } from "node:os";
import { fileURLToPath } from "node:url";
import { requestQemuShutdown, waitForQemu } from "./qmp.js";
import { availableHostMemory, estimatedVmMemoryMiB } from "./memory.js";
import { runProcess } from "./process.js";
import { probeStorage } from "./storage-probe.js";
import { requestAppleVmShutdown, waitForAppleVm } from "./apple.js";
import { readyGuest } from "./guest-ready.js";
import { VectisError, type Environment } from "../../protocol/src/index.js";
import { instanceIdentity } from "./instance-identity.js";
import { verifyQemuIsolation } from "./qemu-isolation.js";

export interface RuntimeOptions {
  readonly home: string;
  readonly appleHelper?: string;
  readonly qemu?: string;
  readonly qemuImg?: string;
  readonly swtpm?: string;
}
export interface OwnedInstance {
  readonly id: string;
  readonly process: ChildProcess;
  readonly directory: string;
  readonly settled: Promise<void>;
  readonly macAddress?: string;
  readonly vmPid?: number;
  readonly sshHost?: string;
  readonly sshPort?: number;
  readonly knownHostsPath?: string;
}

async function removeInstanceDirectory(
  directory: string,
  receipt?: { instanceId: string; pid: number },
) {
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    // Recursive removal may delete the helper's receipt before failing on Finder metadata.
    if (receipt)
      await writeFile(join(directory, "exit-receipt.json"), JSON.stringify(receipt), {
        mode: 0o600,
      }).catch(() => {});
    throw error;
  }
}

export class VmRuntime {
  private readonly owned = new Map<string, OwnedInstance & { os: Environment["os"] }>();
  constructor(readonly options: RuntimeOptions) {}
  directoryFor(id: string, environment: Environment) {
    return join(environment.storagePath ?? join(this.options.home, "instances"), id);
  }
  validateResources(environment: Environment) {
    validateEnvironmentEgress(environment);
    if (environment.x64 === "rosetta" && environment.os !== "linux")
      throw new VectisError(
        "unsupported",
        "Rosetta x86_64 support is available only for Linux environments.",
      );
    if (
      !isAbsolute(environment.basePath) ||
      (environment.storagePath && !isAbsolute(environment.storagePath))
    )
      throw new VectisError("invalid_path", "Image and VM storage paths must be absolute.");
    if (
      !Number.isInteger(environment.cpu) ||
      environment.cpu < 1 ||
      environment.cpu > cpus().length
    )
      throw new VectisError("invalid_resources", "CPU count exceeds this host's capacity.");
    if (!Number.isInteger(environment.memoryMiB) || environment.memoryMiB < 512)
      throw new VectisError("invalid_resources", "Memory must be at least 512 MiB.");
    if (environment.memoryMiB * 1024 ** 2 > totalmem() * 0.75)
      throw new VectisError(
        "invalid_resources",
        "VM memory exceeds the host budget of 75 percent.",
      );
  }
  async validate(environment: Environment) {
    this.validateResources(environment);
    const base = await stat(resolve(environment.basePath)).catch(() => undefined);
    if (!base || (environment.os === "macos" ? !base.isDirectory() : !base.isFile()))
      throw new VectisError(
        "missing_image",
        "The prepared image is missing or has the wrong type.",
        "Provide an existing raw Linux disk, qcow2 Windows disk, or installed macOS bundle.",
      );
    if (environment.storagePath) {
      const storage = await stat(environment.storagePath).catch(() => undefined);
      if (!storage?.isDirectory())
        throw new VectisError(
          "storage_unavailable",
          "The selected VM storage directory is unavailable.",
          "Connect the selected drive and create or select an existing VM directory.",
        );
      await access(environment.storagePath, constants.W_OK | constants.X_OK).catch(() => {
        throw new VectisError(
          "storage_unavailable",
          "The selected VM storage directory is not writable.",
          "Allow Vectis access to the selected directory or choose another location.",
        );
      });
    }
  }
  async start(
    id: string,
    environment: Environment,
    onExit: (cleaned: boolean) => void,
    signal?: AbortSignal,
    options: { cacheDisk?: CacheDisk | string | undefined; diskInPlace?: boolean } = {},
  ): Promise<OwnedInstance> {
    signal?.throwIfAborted();
    const { cacheDisk } = options;
    if (options.diskInPlace && cacheDisk)
      throw new VectisError("invalid_configuration", "Provisioning VMs cannot attach cache disks.");
    await this.validate(environment);
    signal?.throwIfAborted();
    if (process.platform !== "darwin" || process.arch !== "arm64")
      throw new VectisError("unsupported_host", "This release requires an Apple Silicon Mac.");
    if (estimatedVmMemoryMiB(environment) * 1024 * 1024 > (await availableHostMemory()))
      throw new VectisError(
        "insufficient_memory",
        "Not enough free host memory for this instance.",
        "Stop an idle instance or free host memory, then retry.",
      );
    if (environment.state !== "ready")
      throw new VectisError(
        "setup_required",
        "The environment still needs setup.",
        "Complete guest setup and mark the prepared environment ready.",
      );
    if (
      environment.os === "linux" &&
      environment.sshUser &&
      environment.sshHostKeyMode !== "instance"
    )
      throw new VectisError(
        "setup_required",
        "This Linux image shares its SSH host identity between instances.",
        "Prepare a new Linux environment to enable per-instance SSH host keys.",
      );
    const executable = environment.os === "windows" ? this.options.qemu : this.options.appleHelper;
    if (!executable)
      throw new VectisError(
        "runtime_missing",
        `The ${environment.os} VM runtime is not configured.`,
        "Configure VECTIS_APPLE_HELPER or VECTIS_QEMU and restart the service.",
      );
    await access(executable, constants.X_OK).catch(() => {
      throw new VectisError("runtime_missing", "The configured VM runtime is not executable.");
    });
    if (environment.os === "windows") await verifyQemuIsolation(executable, signal);
    const root = environment.storagePath ?? join(this.options.home, "instances");
    await probeStorage(
      environment.os === "macos" ? join(environment.basePath, "disk.img") : environment.basePath,
      root,
      signal,
      { createDirectory: !environment.storagePath, instanceId: id },
    );
    const directory = this.directoryFor(id, environment);
    await mkdir(directory, { mode: 0o700 });
    let launched = false;
    let serial: Awaited<ReturnType<typeof createSerialLog>> | undefined;
    try {
      signal?.throwIfAborted();
      const cachePath = cacheDisk ? join(directory, "cache.img") : undefined;
      if (cacheDisk && cachePath)
        await runProcess(
          "/bin/cp",
          ["-c", typeof cacheDisk === "string" ? cacheDisk : cacheDisk.sourcePath, cachePath],
          signal,
        );
      let args: string[];
      let knownHostsPath: string | undefined;
      if (environment.os === "windows") {
        if (
          !environment.firmwarePath ||
          !environment.firmwareVarsPath ||
          !this.options.qemuImg ||
          !this.options.swtpm
        )
          throw new VectisError(
            "setup_required",
            "Windows requires ARM64 UEFI code, a variables template, swtpm, and qemu-img.",
            "Configure the prepared Windows image, firmwarePath, firmwareVarsPath and VECTIS_SWTPM.",
          );
        await access(this.options.swtpm, constants.X_OK);
        if (options.diskInPlace) {
          await symlink(resolve(environment.basePath), join(directory, "disk.qcow2"));
          await symlink(resolve(environment.firmwareVarsPath), join(directory, "uefi-vars.fd"));
          if (!environment.tpmStatePath)
            throw new VectisError("setup_required", "In-place Windows boot requires TPM state.");
          await symlink(resolve(environment.tpmStatePath), join(directory, "tpm"));
        } else {
          await copyFile(
            resolve(environment.firmwareVarsPath),
            join(directory, "uefi-vars.fd"),
            constants.COPYFILE_FICLONE,
          );
          if (environment.tpmStatePath)
            await cp(resolve(environment.tpmStatePath), join(directory, "tpm"), {
              recursive: true,
              mode: constants.COPYFILE_FICLONE,
            });
          else await mkdir(join(directory, "tpm"), { mode: 0o700 });
          const disk = join(directory, "disk.qcow2");
          await runProcess(
            this.options.qemuImg,
            ["create", "-f", "qcow2", "-F", "qcow2", "-b", resolve(environment.basePath), disk],
            signal,
          );
        }
        args = windowsVmArguments({
          firmwarePath: environment.firmwarePath,
          ...(cachePath ? { cacheDiskPath: cachePath } : {}),
          ...(environment.egress !== undefined ? { egress: environment.egress } : {}),
          cpu: environment.cpu,
          memoryMiB: environment.memoryMiB,
        });
      } else {
        const destination = options.diskInPlace
          ? resolve(environment.basePath)
          : join(directory, environment.os === "macos" ? "bundle" : "disk.img");
        if (!options.diskInPlace)
          await runProcess("/bin/cp", ["-cR", resolve(environment.basePath), destination], signal);
        let seedPath = environment.seedPath;
        if (environment.os === "linux" && environment.sshHostKeyMode === "instance") {
          const identity = await instanceIdentity(directory, id, signal);
          seedPath = identity.seedPath;
          knownHostsPath = identity.knownHostsPath;
        }
        args = [
          "run",
          environment.os,
          destination,
          String(environment.cpu),
          String(environment.memoryMiB),
          join(directory, "efi.bin"),
          ...(seedPath ? [resolve(seedPath)] : []),
          ...(environment.x64 === "rosetta" ? ["--rosetta"] : []),
          ...(cachePath ? ["--cache-disk", cachePath] : []),
        ];
      }
      await writeFile(
        join(directory, "owner.json"),
        JSON.stringify({ instanceId: id, servicePid: process.pid, environmentId: environment.id }),
        { mode: 0o600 },
      );
      const supervised = environment.os === "windows";
      const supervisor = fileURLToPath(
        new URL(
          import.meta.url.endsWith(".ts") ? "./supervisor.ts" : "./supervisor.js",
          import.meta.url,
        ),
      );
      signal?.throwIfAborted();
      if (environment.os === "linux")
        serial = await createSerialLog(this.options.home, id).catch(() => undefined);
      signal?.throwIfAborted();
      const child = spawn(
        supervised ? process.execPath : executable,
        supervised ? [supervisor, executable, ...args] : args,
        {
          stdio: ["pipe", "pipe", supervised || serial ? "pipe" : "ignore"],
          detached: false,
          ...(supervised ? { cwd: directory } : {}),
          env: {
            ...process.env,
            VECTIS_EXIT_RECEIPT: join(directory, "exit-receipt.json"),
            VECTIS_INSTANCE_ID: id,
            ...(supervised && this.options.swtpm
              ? { VECTIS_VM_TPM_EXECUTABLE: this.options.swtpm }
              : {}),
          },
        },
      );
      launched = true;
      if (serial && child.stderr) serial.attach(child.stderr);
      child.stdin?.on("error", () => {});
      const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
      const settled = closed.then(async () => {
        let cleaned = false;
        try {
          await serial?.close().catch(() => {});
          if (cachePath && cacheDisk && typeof cacheDisk !== "string")
            await cacheDisk.stopped(cachePath);
          await removeInstanceDirectory(
            directory,
            child.pid ? { instanceId: id, pid: child.pid } : undefined,
          );
          cleaned = true;
        } finally {
          this.owned.delete(id);
          onExit(cleaned);
        }
      });
      void settled.catch(() => {});
      const instance = {
        id,
        os: environment.os,
        process: child,
        directory,
        settled,
        ...(knownHostsPath ? { knownHostsPath } : {}),
      };
      this.owned.set(id, instance);
      const cancel = () => {
        void this.stop(id).catch(() => {});
      };
      signal?.addEventListener("abort", cancel, { once: true });
      let network: { macAddress?: string; vmPid?: number; sshHost?: string; sshPort?: number } = {};
      try {
        signal?.throwIfAborted();
        if (environment.os === "windows")
          network = { sshHost: "127.0.0.1", sshPort: await waitForQemu(child) };
        else network = await waitForAppleVm(child);
        if (environment.x64 === "rosetta")
          await readyGuest(
            environment,
            {
              id,
              environmentId: environment.id,
              status: "running",
              pid: child.pid ?? 0,
              createdAt: new Date().toISOString(),
              ...network,
              ...(knownHostsPath ? { knownHostsPath } : {}),
            },
            signal ?? new AbortController().signal,
          );
        signal?.throwIfAborted();
        if (child.exitCode !== null || child.signalCode !== null)
          throw new VectisError("vm_start_failed", "The VM stopped during startup.");
      } catch (error) {
        if (this.owned.has(id)) await this.stop(id);
        else await settled;
        throw error;
      } finally {
        signal?.removeEventListener("abort", cancel);
      }
      child.stdout?.resume();
      child.stderr?.resume();
      const ready = { ...instance, ...network };
      this.owned.set(id, ready);
      return ready;
    } catch (error) {
      if (!launched) {
        await serial?.close().catch(() => {});
        await removeInstanceDirectory(directory);
      }
      throw error;
    }
  }
  async hasWorkDirectory(id: string, directory = join(this.options.home, "instances", id)) {
    return stat(directory).then(
      () => true,
      (error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
        throw error;
      },
    );
  }
  async reconcile(
    id: string,
    directory = join(this.options.home, "instances", id),
  ): Promise<boolean> {
    if (this.owned.has(id)) return false;
    if (!(await this.hasWorkDirectory(id, directory))) return true;
    try {
      const receipt = Schema.decodeUnknownSync(
        Schema.Struct({ instanceId: Schema.String, pid: Schema.Int }),
      )(JSON.parse(await readFile(join(directory, "exit-receipt.json"), "utf8")));
      if (receipt.instanceId !== id || receipt.pid <= 0) return false;
      try {
        process.kill(receipt.pid, 0);
        return false;
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) return false;
      }
      await removeInstanceDirectory(directory, receipt);
      return true;
    } catch {
      return false;
    }
  }
  async requestShutdown(id: string): Promise<boolean> {
    const instance = this.owned.get(id);
    if (!instance) throw new VectisError("not_owned", "This service does not own this VM.");
    return instance.os === "windows"
      ? requestQemuShutdown(instance.process)
      : requestAppleVmShutdown(instance.process);
  }
  async stop(id: string) {
    const instance = this.owned.get(id);
    if (!instance)
      throw new VectisError(
        "not_owned",
        "This service does not own a running instance with that ID.",
        "Inspect interrupted instances; Vectis never kills an unverified PID.",
      );
    if (instance.process.exitCode === null && instance.process.signalCode === null)
      instance.process.kill("SIGTERM");
    const timer = setTimeout(() => {
      if (instance.process.exitCode === null && instance.process.signalCode === null)
        instance.process.kill("SIGKILL");
    }, 5000);
    try {
      await instance.settled;
    } finally {
      clearTimeout(timer);
    }
  }
  async close() {
    await Promise.all([...this.owned.keys()].map((id) => this.stop(id)));
  }
}
