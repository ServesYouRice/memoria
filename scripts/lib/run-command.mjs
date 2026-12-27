import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { projectRoot } from './runtime.mjs';

/**
 * Runs an operator command: the compiled one where it exists (the production
 * image has no tsx), otherwise its TypeScript source in scripts/.
 */
export async function runCommand(name) {
  const compiled = join(projectRoot, 'dist', `${name}.mjs`);
  if (existsSync(compiled)) {
    process.env.NODE_ENV ||= 'production';
    await import(pathToFileURL(compiled).href);
    return;
  }
  const result = spawnSync(
    process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm',
    ['exec', 'tsx', join(projectRoot, 'scripts', `${name}.ts`), ...process.argv.slice(2)],
    { stdio: 'inherit', shell: process.platform === 'win32' },
  );
  process.exit(result.status ?? 1);
}
