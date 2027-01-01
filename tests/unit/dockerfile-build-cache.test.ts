/**
 * IMP-144 (handbook RUN-ME-2): the runtime image does not carry webpack's
 * build cache, which doubled the image to about 2 GB.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { sumLayerSizes } from "../../scripts/gate.mjs";

describe("Dockerfile", () => {
  it("drops .next/cache in the build stage before the runtime copy", () => {
    const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
    const build = dockerfile.slice(
      dockerfile.indexOf(" AS build"),
      dockerfile.indexOf(" AS runtime"),
    );
    expect(build).toMatch(/pnpm build[\s\S]*rm -rf \.next\/cache/);
  });

  it("removes build-only files in the layer that made them", () => {
    // In a later layer they would still be part of the image.
    const dockerfile = readFileSync(join(process.cwd(), "Dockerfile"), "utf8");
    const step = dockerfile
      .split(/^RUN /m)
      .find((command) => command.includes("pnpm prune --prod"));
    expect(step).toContain("find node_modules -type f");
    expect(step).toContain("@next+swc-*");
  });

  it("adds up the layers of the image for the size limit (IMP-156)", () => {
    expect(sumLayerSizes("0\n1200\n300\n")).toBe(1500);
    expect(sumLayerSizes("1.2GB\n0")).toBeNaN();
    expect(sumLayerSizes("")).toBe(0);
  });
});
