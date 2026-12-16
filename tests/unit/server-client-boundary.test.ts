import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

const root = path.resolve(__dirname, "../..");
const src = path.join(root, "src");
const EXTENSIONS = [".ts", ".tsx", ".mjs", ".js"];

function stripComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

/** A module is a client module when its first statement is "use client". */
function isClientModule(source: string) {
  return /^\s*["']use client["']/.test(stripComments(source));
}

function resolveModule(fromFile: string, specifier: string) {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(src, specifier.slice(2));
  else if (specifier.startsWith(".")) {
    base = path.resolve(path.dirname(fromFile), specifier);
  } else return undefined; // a package
  const candidates = [
    base,
    ...EXTENSIONS.map((extension) => base + extension),
    ...EXTENSIONS.map((extension) => path.join(base, "index" + extension)),
  ];
  return candidates.find(
    (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
  );
}

interface StaticImport {
  specifier: string;
  /** Local names of the values (not types) the statement brings in. */
  values: string[];
}

function staticImports(source: string): StaticImport[] {
  const found: StaticImport[] = [];
  const statement =
    /^\s*(import|export)\s+(type\s+)?([\w*{}\s,$]+?)\s+from\s+["']([^"']+)["']/gm;
  for (const match of stripComments(source).matchAll(statement)) {
    const [, , typeOnly, clause, specifier] = match;
    if (typeOnly) continue;
    const values: string[] = [];
    const named = /\{([^}]*)\}/.exec(clause);
    for (const part of named ? named[1].split(",") : []) {
      const binding = part.trim();
      if (!binding || binding.startsWith("type ")) continue;
      values.push(
        binding
          .split(/\s+as\s+/)
          .pop()!
          .trim(),
      );
    }
    const outside = clause.replace(/\{[^}]*\}/, "");
    const namespace = /\*\s+as\s+(\w+)/.exec(outside);
    if (namespace) values.push(`* as ${namespace[1]}`);
    else if (/\*/.test(outside)) values.push("*");
    const byDefault = /^\s*(\w+)/.exec(outside.replace(/\*\s+as\s+\w+/, ""));
    if (byDefault) values.push(byDefault[1]);
    found.push({ specifier, values });
  }
  return found;
}

/** `Button`, `PWARegister`: a component. `appColor`, `brand`, `MAX_ITEMS`: not. */
function looksLikeComponent(name: string) {
  return /^[A-Z]/.test(name) && /[a-z]/.test(name);
}

function filesUnder(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name)
      ? [full]
      : [];
  });
}

describe("Server Components and client modules", () => {
  // On the server, every export of a "use client" module is a client
  // reference. A Server Component can render one as a component; calling it
  // or reading into it throws in a production render ("Attempted to call
  // appColor() from the server but appColor is on the client"), which is how
  // the canvas route's loading.tsx took every canvas page down, and before
  // that the not-found page (TASK-057).
  it("takes only components and types from client modules", () => {
    const sources = new Map<string, string>();
    const read = (file: string) => {
      if (!sources.has(file)) sources.set(file, readFileSync(file, "utf8"));
      return sources.get(file)!;
    };

    // Everything the server renders or runs starts in src/app. Walk its
    // imports, stopping at each client module: what lies behind one runs in
    // the client bundle.
    const queue = filesUnder(path.join(src, "app")).filter(
      (file) => !isClientModule(read(file)),
    );
    const seen = new Set(queue);
    const problems: string[] = [];

    while (queue.length > 0) {
      const file = queue.pop()!;
      for (const { specifier, values } of staticImports(read(file))) {
        const target = resolveModule(file, specifier);
        if (!target || !/\.(ts|tsx|mjs|js)$/.test(target)) continue;
        if (isClientModule(read(target))) {
          const wrong = values.filter((name) => !looksLikeComponent(name));
          if (wrong.length > 0) {
            problems.push(
              `${path.relative(root, file)} takes ${wrong.join(", ")} from ${path.relative(root, target)}`,
            );
          }
        } else if (!seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }

    expect(problems.sort()).toEqual([]);
  });
});
