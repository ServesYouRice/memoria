// `pnpm uploads:recompute-quota`.
import { runCommand } from './lib/run-command.mjs';

await runCommand('recompute-upload-quota');
