import { access, mkdir, open, opendir, statfs } from "node:fs/promises";
import { constants } from "node:fs";

const [, , source, directory, create] = process.argv;
if (!source || !directory) throw new Error("Storage probe requires image and directory paths.");

async function step<T>(name: string, operation: () => Promise<T>): Promise<T> {
  process.stderr.write(`step ${name}\n`);
  try {
    return await operation();
  } catch (error) {
    if (error instanceof Error && "code" in error && typeof error.code === "string")
      process.stderr.write(`errno ${name} ${error.code}\n`);
    throw error;
  }
}

try {
  if (create === "create")
    await step("mkdir", () => mkdir(directory, { recursive: true, mode: 0o700 }));
  const folder = await step("opendir", () => opendir(directory));
  try {
    await step("readdir", () => folder.read());
  } finally {
    await step("closedir", () => folder.close());
  }
  await step("access", () => access(directory, constants.W_OK | constants.X_OK));
  const file = await step("open", () => open(source, "r"));
  try {
    if (!(await step("fstat", () => file.stat())).isFile())
      throw new Error("Expected a regular image file.");
    await step("read", () => file.read(Buffer.alloc(1), 0, 1, 0));
  } finally {
    await step("close", () => file.close());
  }
  const { bavail, bsize } = await step("statfs", () => statfs(directory));
  process.stdout.write(String(bavail * bsize));
} catch {
  process.exitCode = 1;
}
