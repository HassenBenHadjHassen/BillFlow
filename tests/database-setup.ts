import { copyFileSync, mkdtempSync } from "node:fs";
import path from "node:path";
import { inject } from "vitest";

const fixture = inject("databaseFixture");
const directory = mkdtempSync(path.join(path.dirname(fixture), "suite-"));
const database = path.join(directory, "test.db");
copyFileSync(fixture, database);
process.env.DATABASE_URL = "file:" + database.replaceAll("\\", "/");
process.env.STORAGE_DIR = path.join(directory, "storage");
