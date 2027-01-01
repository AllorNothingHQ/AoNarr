import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

// gosu runs as root in the entrypoint, so what is installed has to be verified: apt checks the package's signature,
// where a plain download saved whatever the server answered, an error page included.
describe("gosu in the images", () => {
  it.each(["Dockerfile.combined", "server/Dockerfile"])("comes from Debian's signed package in %s", (file) => {
    // Comments out and continued lines joined, so one RUN is one line.
    const text = fs
      .readFileSync(path.join(repoRoot, file), "utf-8")
      .replace(/^\s*#.*\r?\n/gm, "")
      .replace(/\\\r?\n/g, " ");

    expect(text).toMatch(/apt-get install -y --no-install-recommends[^&\n]*\sgosu(\s|$)/m);
    expect(text).not.toMatch(/(curl|wget)[^\n]*\/gosu/); // a download, not the packages of the same names
  });
});
