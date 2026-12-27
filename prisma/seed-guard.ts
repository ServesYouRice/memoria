/**
 * The seed creates accounts with a published password and, by adding users,
 * permanently turns off first-run setup. It must never run in production.
 * `prisma migrate dev` / `migrate reset` run it with NODE_ENV usually unset,
 * so only an explicit production environment is refused.
 */
export function assertSeedAllowed(env: { NODE_ENV?: string }): void {
  if (env.NODE_ENV === "production") {
    throw new Error(
      "Refusing to seed: NODE_ENV is production. The development seed creates fixture accounts with a known password and disables first-run setup.",
    );
  }
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The development cleanup deletes every user and canvas, so it runs only on a
 * database on this computer. An env file that says development but names a
 * remote database gets the fixtures at most, never the cleanup.
 */
export function shouldCleanBeforeSeed(env: {
  NODE_ENV?: string;
  DATABASE_URL?: string;
}): boolean {
  if (env.NODE_ENV !== "development" || !env.DATABASE_URL) return false;
  try {
    const url = new URL(env.DATABASE_URL);
    // `?host=` overrides the host in the address.
    return LOOPBACK_HOSTS.has(url.hostname) && !url.searchParams.has("host");
  } catch {
    return false;
  }
}
