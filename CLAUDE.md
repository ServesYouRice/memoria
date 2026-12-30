@AGENTS.md

## Checks before a push

- In Claude web sessions, `.claude/hooks/session-start.sh` installs the pinned Node and pnpm, the packages and the Prisma client, and starts a private PostgreSQL 18 on port 5441.
- Run `.claude/hooks/check.sh` before every push and pull request. It runs `pnpm gate fast build audit` and the Redis ACL tests against a local redis-server.
- It leaves out `pnpm gate integration`: Prisma refuses `migrate reset` from an agent without the user's consent. It also leaves out `container`, `e2e` and `perf`, which need a Docker daemon that Claude web sessions lack. Run those on the dev machine for changes that call for them (AGENTS.md).
- On Windows and on a Mac run `.claude/hooks/check-in-container.sh` instead, after committing: the same checks on the commit at `HEAD`, in a Linux container. It needs Docker Desktop running.
- In every Claude session, on the web and on a computer, pushes and pull requests are blocked until the checks passed on the exact code being pushed. Changes to documents only and branch deletes pass. A push typed by hand in a terminal meets only the pre-push hook.
- Never bypass, skip or weaken checks to get past this gate.
- If a check cannot run, tell the user.
