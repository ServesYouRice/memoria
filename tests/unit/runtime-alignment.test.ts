import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, normalize, relative } from "node:path";
import { describe, expect, it } from "vitest";

describe("supported Node runtime", () => {
  it("pins the same LTS release in the local gate and both production image stages", () => {
    const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
      engines: { node: string };
    };
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const gate = readFileSync("scripts/gate.mjs", "utf8");

    expect(packageJson.engines.node).toBe(">=26.15.0 <27");
    expect(dockerfile.match(/FROM node:26\.15\.0-alpine/g)).toHaveLength(2);
    expect(gate).toContain("export const NODE_VERSION = '26.15.0';");
  });

  it("pins the same pnpm release in the local gate and package.json", () => {
    const packageJson = JSON.parse(readFileSync("package.json", "utf8")) as {
      packageManager: string;
    };
    const gate = readFileSync("scripts/gate.mjs", "utf8");

    expect(packageJson.packageManager).toBe("pnpm@11.29.1");
    expect(gate).toContain("export const PNPM_VERSION = '11.29.1';");
  });

  it("builds both image stages from one base, pinned by digest", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const bases = [...dockerfile.matchAll(/^FROM (node:\S+) AS/gm)].map(
      (match) => match[1],
    );
    expect(bases).toHaveLength(2);
    expect(new Set(bases).size).toBe(1);
    expect(bases[0]).toMatch(/@sha256:[0-9a-f]{64}$/);
  });
});

describe("production runtime image contents", () => {
  function scriptFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return scriptFiles(path);
      return /\.(mjs|js)$/.test(entry.name) ? [path] : [];
    });
  }

  it("copies every file outside scripts/ that runtime scripts import", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const runtimeStage = dockerfile.slice(dockerfile.indexOf("AS runtime"));
    const copied = [
      ...runtimeStage.matchAll(/COPY --from=build \S+ \/app\/(\S+)/g),
    ].map((match) => match[1]);
    const missing: string[] = [];
    // Follow the imports of each file found outside scripts/ too: the image
    // of 2026-12-16 shipped s3-client.mjs without the s3-endpoint.mjs it
    // imports, and web, sync and worker failed at start.
    const queue = scriptFiles("scripts");
    const seen = new Set(queue);

    for (let file = queue.shift(); file; file = queue.shift()) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(
        /from\s+['"](\.{1,2}\/[^'"]+)['"]/g,
      )) {
        const target = normalize(join(dirname(file), match[1]));
        if (target.startsWith("scripts/")) continue;
        const shipped = copied.some(
          (path) => target === path || !relative(path, target).startsWith(".."),
        );
        if (!shipped) missing.push(`${file} -> ${target}`);
        if (
          !seen.has(target) &&
          /\.(mjs|js)$/.test(target) &&
          existsSync(target)
        ) {
          seen.add(target);
          queue.push(target);
        }
      }
    }

    expect(missing).toEqual([]);
  });

  it("carries its commit as the revision label and the app's release", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const runtimeStage = dockerfile.slice(dockerfile.indexOf("AS runtime"));

    expect(runtimeStage).toMatch(/^ARG REVISION=""$/m);
    expect(runtimeStage).toContain(
      'org.opencontainers.image.revision="${REVISION}"',
    );
    expect(runtimeStage).toMatch(/^ENV SENTRY_RELEASE="\$\{REVISION\}"$/m);
  });

  it("takes pending Alpine fixes and leaves no npm for the release scan to find", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const runtimeStage = dockerfile.slice(dockerfile.indexOf("AS runtime"));

    expect(runtimeStage).toMatch(/RUN apk upgrade --no-cache/);
    expect(runtimeStage).toMatch(
      /npm install --global pnpm@\S+ \\\n\s+&& rm -rf \/usr\/local\/lib\/node_modules\/npm \/usr\/local\/bin\/npm \/usr\/local\/bin\/npx/,
    );
  });
});
