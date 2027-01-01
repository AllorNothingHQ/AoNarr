import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// Without --fail, curl saves an error page and reports success, so the image ends up with an HTML page as its program.
describe("downloads while the images are built", () => {
  it.each(["Dockerfile.combined", "server/Dockerfile"])("stop the build on an error answer in %s", (file) => {
    const downloads = fs
      .readFileSync(path.join(repoRoot, file), "utf-8")
      .replace(/^\s*#.*\r?\n/gm, "")
      .replace(/\\\r?\n/g, " ")
      .split(/\r?\n|&&/)
      .filter((command) => /\bcurl\s.*https:\/\//.test(command));

    expect(downloads.length).toBeGreaterThanOrEqual(2);
    for (const command of downloads) expect(command).toMatch(/\s(--fail|-[a-zA-Z]*f[a-zA-Z]*)\s/);
  });
});
