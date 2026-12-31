/**
 * Failure drills on the production image (no browser needed; Docker is).
 *
 *   pnpm drill                      all of them
 *   pnpm drill cache migration      named ones
 *   pnpm drill export --skip-image-build --keep
 *
 * MEMORIA_E2E_IMAGE names the image, MEMORIA_DRILL_NEXT_IMAGE the "new
 * release" of the migration drill. Results: docs/operations/failure-drills.md.
 */
import { compose, HOST_ENV, IMAGE, runDocker, type Finding } from "./stack";

Object.assign(process.env, HOST_ENV);

const DRILLS: Record<string, () => Promise<Finding[]>> = {
  migration: async () => (await import("./migration")).migrationDrill(),
  export: async () => (await import("./export")).exportDrill(),
  cache: async () => (await import("./cache")).cacheDrill(),
};

const flags = process.argv.slice(2).filter((value) => value.startsWith("--"));
const named = process.argv.slice(2).filter((value) => !value.startsWith("--"));
const unknown = [
  ...named.filter((name) => !DRILLS[name]),
  ...flags.filter((flag) => !["--keep", "--skip-image-build"].includes(flag)),
];
if (unknown.length > 0) {
  console.error(
    `Unknown: ${unknown.join(", ")}. Drills: ${Object.keys(DRILLS).join(", ")}`,
  );
  process.exit(2);
}

let failed = false;
try {
  if (!flags.includes("--skip-image-build"))
    await runDocker(["build", "--tag", IMAGE, "."]);
  for (const name of named.length > 0 ? named : Object.keys(DRILLS)) {
    // Each drill gets a stack and a database of its own.
    await compose(["down", "--volumes", "--remove-orphans"]);
    await compose(["up", "-d", "--wait", "--wait-timeout", "240"]);
    const started = new Date();
    const findings = await DRILLS[name]!();
    console.warn(`\n${name}, ${started.toISOString()}\n`);
    console.warn("| Measured | Result | Holds |\n| --- | --- | --- |");
    for (const { measure, value, ok } of findings) {
      console.warn(`| ${measure} | ${value} | ${ok ? "yes" : "NO"} |`);
      if (!ok) failed = true;
    }
  }
} catch (error) {
  console.error(error);
  failed = true;
  const logs = await compose(["logs", "--tail", "40", "--no-color"], {
    allowFailure: true,
  });
  console.error(logs.output);
} finally {
  if (!flags.includes("--keep"))
    await compose(["down", "--volumes", "--remove-orphans"], {
      allowFailure: true,
    });
}
process.exit(failed ? 1 : 0);
