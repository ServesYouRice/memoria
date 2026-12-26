import { existsSync } from "fs";
import path from "path";
import { config as loadDotenv } from "dotenv";

/**
 * Loads `.env` (or MEMORIA_ENV_FILE) on import; variables already set win.
 * `env.ts` imports it before validating. A script that must not need the whole
 * application environment, such as the seed, imports it alone.
 */
const envFilePath = process.env.MEMORIA_ENV_FILE || ".env";
const resolvedEnvPath = path.resolve(process.cwd(), envFilePath);

if (!process.env.MEMORIA_SKIP_ENV_FILE_LOAD && existsSync(resolvedEnvPath)) {
  loadDotenv({ path: resolvedEnvPath, quiet: true });
}
