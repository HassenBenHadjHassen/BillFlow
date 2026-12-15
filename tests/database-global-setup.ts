import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    databaseFixture: string;
  }
}

export default function setup(project: TestProject) {
  const root = path.resolve(import.meta.dirname, "..");
  const parent = path.resolve(tmpdir());
  const directory = mkdtempSync(path.join(parent, "billflow-vitest-"));
  const database = path.join(directory, "empty.db");
  const cleanup = () => {
    if (path.dirname(directory) === parent && path.basename(directory).startsWith("billflow-vitest-")) {
      rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  };
  try {
    const schema = execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "diff",
      "--from-empty", "--to-schema-datamodel", "prisma/schema.prisma", "--script"], { cwd: root, encoding: "utf8" });
    const sqlite = new DatabaseSync(database);
    try {
      sqlite.exec(schema);
      sqlite.exec(readFileSync(path.join(root, "prisma/invoice-reference-lifecycle-upgrade.sql"), "utf8"));
    }
    finally { sqlite.close(); }
    project.provide("databaseFixture", database);
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}
