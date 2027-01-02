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

/**
 * What makes a build a checked build: for each job that checks, every step
 * that runs a part of the full check or that builds, scans or starts the
 * image, word for word and in order. The test compares them whole, so a check
 * that is taken out, commented out, made conditional or given a flag that
 * skips a part, or whose failure is passed over, fails here. Whoever changes
 * a check changes it in both places, and the reviewer sees both.
 */
const CHECKS: Record<string, string[]> = {
  checks: [
    [
      "      - name: Run the gate",
      "        env:",
      "          TEST_DATABASE_URL: postgresql://memoria:memoria@127.0.0.1:5432/memoria_test",
      "          TEST_REDIS_URL: redis://127.0.0.1:6379",
      "        run: pnpm gate fast integration redis build audit",
    ].join("\n"),
  ],
  image: [
    [
      "      - name: Run the gate's image stage",
      "        run: node scripts/gate.mjs container",
    ].join("\n"),
    [
      "      - name: Audit, build and scan the release image (no push)",
      "        id: release",
      "        shell: bash",
      "        run: |",
      '          test "$(git rev-parse --verify \'HEAD^{commit}\')" = "$GITHUB_SHA"',
      '          image="ghcr.io/${GITHUB_REPOSITORY,,}"',
      '          node scripts/release.mjs --image "$image"',
      '          echo "image=$image:${GITHUB_SHA::12}" >> "$GITHUB_OUTPUT"',
    ].join("\n"),
  ],
  browsers: [
    [
      "      - name: Run the gate's browser stage on that image",
      "        env:",
      "          MEMORIA_E2E_IMAGE: ${{ needs.image.outputs.image }}",
      '          E2E_SKIP_IMAGE_BUILD: "1"',
      "        run: pnpm gate e2e",
    ].join("\n"),
  ],
};
/** The only variables a checking job sets for all its steps. */
const JOB_ENV = '    env:\n      GATE_STRICT_RUNTIME: "1"\n';
/** The paths whose change starts a build, and those that cannot. */
const PATHS = [
  '"**"',
  '"!**/*.md"',
  '"!implementation/**"',
  '"!.claude/**"',
  '"docs/integrations/**"',
];
const TOP_KEYS = ["name", "on", "permissions", "concurrency", "jobs"];
const JOB_KEYS = [
  ...["needs", "if", "runs-on", "timeout-minutes", "permissions"],
  ...["services", "env", "steps", "outputs"],
];
const STEP_KEYS = ["name", "id", "if", "uses", "with", "env", "shell", "run"];
/** Shell that goes on after a failure, or ends a step early as a success. */
const PASSED_OVER =
  /\bset \+|\|\|\s*(?:true|:|echo|printf)(?!\w)|;\s*(?:true|:)\s*$|\b(?:exit|return) 0\b|\btrap\b|[^&]&\s*$/m;
const OTHER_CODE =
  /\bgit (?:-\S+ )*(?:checkout|switch|reset|restore|stash|apply|am|pull|merge|revert|cherry-pick|rm)\b/;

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

/** Each step as it stands in the job, without blank lines. */
function steps(job: string): string[] {
  const body = /^ {4}steps:\n((?:(?: {5,}.*)?\n)*)/m.exec(job)?.[1] ?? "";
  return body
    .split(/^(?= {6}- )/m)
    .map((step) => step.replace(/\n\s*(?=\n|$)/g, ""))
    .filter((step) => step !== "");
}

/** Whatever stands at this column: the keys of one level, odd spellings too. */
function keys(text: string, column: number): string[] {
  const at = new RegExp(`^ {${column}}([^\\s:][^:\\n]*)`, "gm");
  return [...text.matchAll(at)].map((match) => match[1]!);
}

/** Nothing but what is allowed, and nothing twice. */
function only(found: string[], allowed: string[]): boolean {
  return (
    found.every((key) => allowed.includes(key)) &&
    new Set(found).size === found.length
  );
}

/** The shell text of a step, with what YAML would fold into an inline one. */
function shellText(step: string): string {
  const match = /^[ -]*run: (.*)((?:\n {9,}.*)*)/m.exec(step);
  if (!match) return "";
  return match[1] === "|" ? match[2]!.slice(1) : `${match[1]}${match[2]}`;
}

/** What could switch a check off, or pass over its failure, in one job. */
function weakened(name: string, job: string): string[] {
  const found: string[] = [];
  const rule = (ok: boolean, problem: string) => {
    if (!ok) found.push(`${name} ${problem}`);
  };
  const all = steps(job);
  const own = CHECKS[name] ?? [];
  const env = job.match(/^ {4}env:.*\n(?:(?: {5,}.*)?\n)*/gm) ?? [];
  rule(only(keys(job, 4), JOB_KEYS), "has a setting the rules do not know");
  rule(
    env.join() === (CHECKS[name] ? JOB_ENV : ""),
    "sets other variables than JOB_ENV",
  );
  rule(
    /^ {4}if: github\.ref [!=]= 'refs\/heads\/main'$/m.test(job),
    "has another condition than the branch",
  );
  rule(
    /^ {4}runs-on: ubuntu-\d\d\.\d\d$/m.test(job),
    "does not run on a named GitHub runner",
  );
  rule(
    /^ {4}steps:\n(?: {6}- .*\n|(?: {8}.*)?\n)+(?: {4}\S|$(?![^]))/m.test(job),
    "has steps the rules cannot read",
  );
  rule(
    all.filter((step) => own.includes(step)).join("\n") === own.join("\n"),
    "does not run its check as CHECKS holds it",
  );
  for (const [at, step] of all.entries()) {
    const shell = shellText(step);
    const lines = shell.split("\n");
    const inside = step.replace("      - ", "        ");
    rule(
      only(keys(inside, 8), STEP_KEYS),
      "has a step with a setting the rules do not know",
    );
    rule(
      !/^ {8}if:/m.test(inside) ||
        (/^ {8}if: failure\(\)$/m.test(inside) &&
          inside.includes("uses: actions/upload-artifact@")),
      "can skip a step",
    );
    rule(
      !/^ {8}shell: (?!bash$)/m.test(inside),
      "has a shell that hides a failure",
    );
    rule(
      !/^ {8}run:/m.test(inside) ||
        /^ {8}run: (?:\|$|[^|>\s].*$(?!\n {9}))/m.test(inside),
      "has a script the rules cannot read",
    );
    rule(!PASSED_OVER.test(shell), "passes over a failure in its shell");
    rule(
      lines.every(
        (line, index) =>
          !line.includes("::error::") ||
          /\b(?:exit|return) 1\b/.test(line) ||
          /^\s*(?:exit|return) 1$/.test(lines[index + 1] ?? ""),
      ),
      "reports an error and goes on",
    );
    rule(
      !shell.includes("curl ") || shell.includes("| sha256sum -c -"),
      "runs a download it did not compare",
    );
    rule(!OTHER_CODE.test(shell), "changes the code it checks");
    rule(
      !step.includes("uses: actions/checkout@") ||
        only(keys(step, 10), ["persist-credentials"]),
      "checks out something else than the commit",
    );
    rule(
      !shell.includes("docker save ") ||
        (all[at - 1] === own.at(-1) &&
          step.includes("IMAGE: ${{ steps.release.outputs.image }}")),
      "saves another image than the one its check just made",
    );
  }
  return found;
}

function violations(raw: string): string[] {
  const text = code(raw);
  const all = jobs(text);
  const found: string[] = [];
  const rule = (ok: boolean, problem: string) => {
    if (!ok) found.push(problem);
  };

  const on = section(text, "on");
  rule(
    keys(on, 2).join() === "push,workflow_dispatch",
    "starts on something else than a push or the button",
  );
  rule(
    on.endsWith("  workflow_dispatch:\n\n"),
    "the button has a choice the rules do not know",
  );
  rule(
    keys(on, 4).join() === "branches,paths" &&
      on.match(/(?<=^ {6}- ).*$/gm)?.join() === ["main", ...PATHS].join(),
    "the paths that start a build are not the ones in PATHS",
  );
  rule(only(keys(text, 0), TOP_KEYS), "sets something for every job");
  rule(
    !/GITHUB_ENV|BASH_ENV/.test(text),
    "a step sets variables for the steps after it",
  );
  rule(
    keys(section(text, "jobs"), 2).join() ===
      ["not-main", ...Object.keys(CHECKS), "upload"].join(),
    "the jobs that check are not the ones in CHECKS",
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
    rule(
      action!.startsWith("actions/"),
      `${action} is not GitHub's own action`,
    );
  }
  for (const [name, job] of Object.entries(all)) {
    found.push(...weakened(name, job));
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
  rule(
    upload.includes("SOURCE: ${{ steps.load.outputs.ref }}") &&
      upload.includes("SHA256: ${{ needs.image.outputs.sha256 }}") &&
      (all["image"] ?? "").includes(
        "      sha256: ${{ steps.save.outputs.sha256 }}\n",
      ),
    "the upload takes another image than the one that was checked",
  );
  // The order of what the upload job does; a missing part is out of order.
  const order = [
    'compare/$GITHUB_SHA...$main_sha" --jq .status',
    'ahead|identical) echo "main contains',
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

type Case = [what: string, broken: string, problem: string];

/** Every check in CHECKS, switched off in each way somebody might. */
function switchedOff(text: string): Case[] {
  const cases: Case[] = [];
  const put = (job: string, from: string, to: string) => {
    const body = jobs(text)[job]!;
    expect(body).toContain(from);
    return text.replace(body, () => body.replace(from, () => to));
  };
  const branch = `${MAIN_ONLY}\n`;
  for (const name of [...Object.keys(CHECKS), "upload"]) {
    for (const more of ["always()", "!failure()", "!cancelled()", "false"]) {
      const to = `${MAIN_ONLY} && ${more}\n`;
      const problem = "another condition than the branch";
      cases.push([`${name} if ${more}`, put(name, branch, to), problem]);
    }
  }
  for (const [name, blocks] of Object.entries(CHECKS)) {
    const held = `${name} does not run its check as CHECKS holds it`;
    const variable = `${JOB_ENV}      SKIP_TESTS: "1"\n`;
    const shell = "    defaults:\n      run:\n        shell: bash {0}\n";
    const needs = "needs: [checks, image, browsers]";
    const fewer = Object.keys(CHECKS).filter((other) => other !== name);
    cases.push(
      [
        `${name} removed`,
        text.replace(`  ${name}:\n${jobs(text)[name]}`, ""),
        "not the ones in CHECKS",
      ],
      [
        `the upload does not wait for ${name}`,
        text.replace(needs, `needs: [${fewer.join(", ")}]`),
        "does not wait for every check",
      ],
      [
        `${name} with a variable`,
        put(name, JOB_ENV, variable),
        "other variables than JOB_ENV",
      ],
      [
        `${name} without its variables`,
        put(name, JOB_ENV, ""),
        "other variables than JOB_ENV",
      ],
      [
        `${name} with another shell`,
        put(name, "    steps:\n", `${shell}    steps:\n`),
        "a setting the rules do not know",
      ],
    );
    for (const block of blocks) {
      const [first, ...rest] = block.split("\n");
      const change = (what: string, to: string) =>
        cases.push([`${name}: ${what}`, put(name, `${block}\n`, to), held]);
      change("step removed", "");
      change("step as an echo", `${first}\n        run: echo checked\n`);
      for (const setting of [
        ...["if: false", "if: success()", "if: always()"],
        ...["continue-on-error: true", "shell: bash {0}"],
        ...["working-directory: docs", 'env:\n          SKIP_TESTS: "1"'],
      ]) {
        const to = [first, `        ${setting}`, ...rest, ""].join("\n");
        change(setting, to);
      }
      for (const command of shellText(block).split("\n")) {
        const plain = command.trim();
        for (const to of [
          ...[`echo ${plain}`, `# ${plain}`, `${plain} || true`],
          ...[`${plain}; true`, `${plain} | tee check.log`, `${plain} &`],
          ...[`if ! ${plain}; then echo failed; fi`, `set +e; ${plain}`],
          ...[`exit 0; ${plain}`, `${plain} --help`],
        ]) {
          change(to, `${block.replace(plain, () => to)}\n`);
        }
      }
    }
  }
  return cases;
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

  it("notices a check that is switched off", () => {
    const text = code(WORKFLOW);
    for (const [what, broken, problem] of switchedOff(text)) {
      expect(broken, what).not.toBe(text);
      expect(violations(broken).join("\n"), what).toContain(problem);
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
    ["\njobs:\n", '\nenv:\n  SKIP: "1"\n\njobs:\n', "for every job"],
    [
      "\njobs:\n",
      "\ndefaults:\n  run:\n    shell: bash {0}\n\njobs:\n",
      "for every job",
    ],
    [
      "  workflow_dispatch:\n",
      "  workflow_dispatch:\n    inputs:\n      skip:\n        type: boolean\n",
      "a choice the rules",
    ],
    ["    paths:\n", '    paths:\n      - "!src/**"\n', "in PATHS"],
    [
      "persist-credentials: false\n",
      "persist-credentials: false\n          ref: v1\n",
      "something else than the commit",
    ],
    [
      "      - name: Run the gate\n",
      "      - run: git checkout HEAD~1\n      - name: Run the gate\n",
      "changes the code",
    ],
    [
      "      - name: Run the gate\n",
      '      - run: echo SKIP=1 >> "$GITHUB_ENV"\n      - name: Run the gate\n',
      "sets variables for the steps after it",
    ],
    [
      "        id: save\n",
      "        id: save\n        if: always()\n",
      "skip a",
    ],
    [" | sha256sum -c -\n          tar", "\n          tar", "a download"],
    ["IMAGE: ${{ steps.release", "IMAGE: ${{ steps.other", "another image"],
    [
      "      - name: Save the image\n",
      "      - run: docker build -t x .\n      - name: Save the image\n",
      "saves another image",
    ],
    [
      "sha256: ${{ steps.save",
      "sha256: ${{ steps.other",
      "takes another image",
    ],
    [
      "SOURCE: ${{ steps.load",
      "SOURCE: ${{ steps.other",
      "takes another image",
    ],
    ["ahead|identical)", "ahead|identical|diverged)", "its own checks"],
    [/(not \$GITHUB_SHA"\n +)exit 1/, 'not $GITHUB_SHA"\n :', "and goes on"],
    ['docker push "$mark"', 'set +e; docker push "$mark"', "passes over"],
    ["shell: bash\n", "shell: bash {0}\n", "a shell that hides a failure"],
    ["  upload:\n", "  Upload_2:\n  upload:\n", "not the ones in CHECKS"],
    ["runs-on: ubuntu-26.04", "runs-on: self-hosted", "named GitHub runner"],
    [
      "--password-stdin\n",
      "--password-stdin\n          | cat\n",
      "cannot read",
    ],
  ])("notices when %s changes", (from, to, problem) => {
    const broken = code(WORKFLOW).replace(from, () => to);
    expect(broken).not.toBe(code(WORKFLOW));
    expect(violations(broken).join("\n")).toContain(problem);
  });
});
