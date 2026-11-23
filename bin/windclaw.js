#!/usr/bin/env node
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(
    `Windclaw requires Node.js 22.18 or newer (found ${process.versions.node}).`,
  );
  process.exit(1);
}

const entry = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "cli.ts",
);

import(pathToFileURL(entry).href).catch((error) => {
  console.error(error);
  process.exit(1);
});
