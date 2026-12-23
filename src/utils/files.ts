import fs from "node:fs/promises";
import path from "node:path";

export async function ensureDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true });
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await fs.mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") await fs.chmod(dirPath, 0o700);
}

export function sanitizeFilePart(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "item";
}

export async function writeJson(filePath: string, value: unknown): Promise<void> {
  await ensureDir(path.dirname(filePath));
  await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export async function writePrivateJson(filePath: string, value: unknown): Promise<void> {
  await writePrivateFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export async function writePrivateFile(filePath: string, value: string | Uint8Array): Promise<void> {
  await ensurePrivateDir(path.dirname(filePath));
  await fs.writeFile(filePath, value, { mode: 0o600 });
  if (process.platform !== "win32") await fs.chmod(filePath, 0o600);
}

export async function ensurePrivateFile(filePath: string): Promise<void> {
  await ensurePrivateDir(path.dirname(filePath));
  const handle = await fs.open(filePath, "a", 0o600);
  await handle.close();
  if (process.platform !== "win32") await fs.chmod(filePath, 0o600);
}

export async function securePrivateTree(rootPath: string): Promise<void> {
  if (process.platform === "win32") {
    await fs.mkdir(rootPath, { recursive: true });
    return;
  }

  await ensurePrivateDir(rootPath);
  const entries = await fs.readdir(rootPath, { withFileTypes: true });
  for (const entry of entries) {
    const entryPath = path.join(rootPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await securePrivateTree(entryPath);
    } else if (entry.isFile()) {
      await fs.chmod(entryPath, 0o600);
    }
  }
}
