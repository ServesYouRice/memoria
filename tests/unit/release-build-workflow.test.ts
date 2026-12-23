/**
 * The release build on GitHub (.github/workflows/release-build.yml). It is
 * the only hosted workflow, and one of its jobs can publish images, so this
 * test holds the rules that keep that safe. Each rule is also broken on
 * purpose below, so the test is shown to notice.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { NODE_VERSION, PNPM_VERSION, STAGES } from "../../scripts/gate.mjs";

const WORKFLOW = readFileSync(".github/workflows/release-build.yml", "utf8");
const MAIN_ONLY = "    if: github.ref == 'refs/heads/main'";

/** The text without comment lines, so that only what runs is checked. */
function code(text: string): string {
  return text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

/** The block under a top-level key. */
function section(text: string, key: string): string {
  const match = new RegExp(`^${key}:.*\\n((?:(?: .*)?\\n)*)`, "m").exec(text);
  return match?.[0] ?? "";
}

function jobs(text: string): Record<string, string> {
  const parts = section(text, "jobs").split(/^ {2}([a-z-]+):\n/m);
  const result: Record<string, string> = {};
  for (let index = 1; index < parts.length; index += 2) {
    result[parts[index]!] = parts[index + 1]!;
  }
  return result;
}

function steps(job: string): string[] {
  return job.split(/^ {6}- /m).slice(1);
}

/** The shell text of a step, or nothing when it runs an action. */
function shellText(step: string): string {
  const match = /^ *run: (?:\|\n((?:(?: {10}.*)?\n?)*)|(.*))/m.exec(step);
  return match?.[1] ?? match?.[2] ?? "";
}

function violations(raw: string): string[] {
  const text = code(raw);
  const all = jobs(text);
  const found: string[] = [];
  const rule = (ok: boolean, problem: string) => {
    if (!ok) found.push(problem);
  };

  const triggers = [...section(text, "on").matchAll(/^ {2}([a-z_]+):/gm)];
  rule(
    triggers.map((match) => match[1]).join() === "push,workflow_dispatch",
    "starts on something else than a push or the button",
  );
  rule(
    /push:\n {4}branches:\n {6}- main\n {4}paths:/.test(text),
    "builds pushes to another branch than main",
  );
  rule(
    section(text, "permissions").trim() === "permissions:\n  contents: read",
    "the workflow's own permission is more than reading",
  );
  rule(
    section(text, "concurrency").trim().split("\n").slice(1).join() ===
      "  group: release-build-${{ github.ref }}-${{ github.sha }}," +
        "  cancel-in-progress: false",
    "one run can cancel another",
  );
  rule(!text.includes("continue-on-error"), "a failure can be passed over");
  rule(!/\bsecrets\b/.test(text), "uses a stored secret");
  for (const [, action] of text.matchAll(/uses: (\S+)/g)) {
    rule(/@[0-9a-f]{40}$/.test(action!), `${action} is not pinned to a commit`);
    rule(action!.startsWith("actions/"), `${action} is not GitHub's own action`);
  }
  for (const [name, job] of Object.entries(all)) {
    if (name !== "not-main") {
      rule(job.includes(MAIN_ONLY), `${name} runs outside main`);
    }
    if (name !== "upload") {
      rule(!/: write|write-all/.test(job), `${name} has a write permission`);
    }
    for (const step of steps(job)) {
      const shell = shellText(step);
      rule(!shell.includes("${{"), `${name} puts an expression in its shell`);
      rule(
        !/[^|]\|[^|]/.test(shell) || step.includes("shell: bash"),
        `${name} has a pipe that hides a failure`,
      );
    }
  }

  const upload = all["upload"] ?? "";
  const needs = /needs: \[(.*)\]/.exec(upload)?.[1]?.split(", ") ?? [];
  rule(
    Object.keys(all)
      .filter((name) => name !== "upload" && name !== "not-main")
      .every((name) => needs.includes(name)),
    "the upload does not wait for every check",
  );
  rule(
    !/uses: (actions\/checkout|\.\/)|scripts\/|\b(node|pnpm|npm|npx) /.test(
      upload,
    ),
    "the upload job runs code from the repository",
  );
  // The order of what the upload job does; a missing part is out of order.
  const order = [
    'compare/$GITHUB_SHA...$main_sha" --jq .status',
    '"$SHA256" "$ARCHIVE" | sha256sum -c -',
    'if [ "$revision" != "$GITHUB_SHA" ]',
    'checked="$(digest_of "$mark"',
    'if [ -n "$built" ] && [ -z "$checked" ]',
    'docker push "$mark"',
    '[ "$checked" != "$pushed" ]',
    'imagetools create --prefer-index=false --tag "$IMAGE:$TAG" "$IMAGE@$checked"',
    'if [ "$built" != "$checked" ]',
  ].map((part) => upload.indexOf(part));
  rule(
    order.every((at, index) => at > (order[index - 1] ?? -1)),
    "the upload skips one of its own checks",
  );
  return found;
}

describe("release build workflow", () => {
  it("is the only hosted workflow", () => {
    expect(readdirSync(".github/workflows")).toEqual(["release-build.yml"]);
  });

  it("keeps the rules", () => {
    expect(violations(WORKFLOW)).toEqual([]);
  });

  it("runs every gate stage but the one that measures the machine", () => {
    const run = [...code(WORKFLOW).matchAll(/gate(?:\.mjs)? ([a-z0-9 ]+)$/gm)]
      .flatMap((match) => match[1]!.split(" "))
      .sort();
    expect(run).toEqual(
      Object.keys(STAGES)
        .filter((stage) => stage !== "perf")
        .sort(),
    );
  });

  it("uses the gate's Node and pnpm, and refuses others", () => {
    const text = code(WORKFLOW);
    const nodes = [...text.matchAll(/node-version: "(.*)"/g)];
    const pnpms = [...text.matchAll(/--global pnpm@(\S+)/g)];
    expect(nodes.map((match) => match[1])).toEqual(Array(3).fill(NODE_VERSION));
    expect(pnpms.map((match) => match[1])).toEqual(Array(3).fill(PNPM_VERSION));
    expect(text.match(/GATE_STRICT_RUNTIME: "1"/g)).toHaveLength(3);
  });

  it("runs the browser tests on the image it uploads", () => {
    const { browsers, upload } = jobs(code(WORKFLOW));
    expect(browsers).toContain("needs: image");
    expect(browsers).toContain(
      "MEMORIA_E2E_IMAGE: ${{ needs.image.outputs.image }}",
    );
    expect(browsers).toContain('E2E_SKIP_IMAGE_BUILD: "1"');
    for (const job of [browsers, upload]) {
      expect(job).toContain("name: server-image");
      expect(job).toContain("SHA256: ${{ needs.image.outputs.sha256 }}");
      expect(job).toContain('"$SHA256" "$ARCHIVE" | sha256sum -c -');
    }
  });

  it.each([
    ["  workflow_dispatch:", "  pull_request:", "starts on something else"],
    ["      - main\n", "      - dev\n", "another branch than main"],
    ["  contents: read\n\n", "  contents: write\n\n", "more than reading"],
    ["in-progress: false", "in-progress: true", "one run can cancel another"],
    ["    timeout-minutes: 45", "    continue-on-error: true", "passed over"],
    ["{{ github.token }}", "{{ secrets.REGISTRY }}", "stored secret"],
    ["uses: actions/", "uses: someone/", "GitHub's own action"],
    [/@[0-9a-f]{40} # v7\.0\.1/, "@v7", "not pinned"],
    [`${MAIN_ONLY}\n`, "", "runs outside main"],
    [
      "    env:\n      GATE",
      "    permissions: write-all\n    env:\n      GATE",
      "has a write permission",
    ],
    ["pnpm gate e2e", "pnpm gate ${{ inputs.stage }}", "an expression"],
    ["run: pnpm gate e2e", "run: pnpm gate e2e | tee log", "hides a failure"],
    ["[checks, image, browsers]", "[image, browsers]", "every check"],
    ["docker tag", "node scripts/tag.mjs", "code from the repository"],
    ["--prefer-index=false ", "", "one of its own checks"],
    ['"$IMAGE@$checked"', '"$mark"', "one of its own checks"],
  ])("notices when %s changes", (from, to, problem) => {
    const broken = code(WORKFLOW).replace(from, () => to);
    expect(broken).not.toBe(code(WORKFLOW));
    expect(violations(broken).join("\n")).toContain(problem);
  });
});
