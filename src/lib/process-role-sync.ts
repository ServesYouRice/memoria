/** Import this before anything that reads `env.ts`, in the sync process only. */
import { setProcessRole } from "./process-role";

setProcessRole("sync");
