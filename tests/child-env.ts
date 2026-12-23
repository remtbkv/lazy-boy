// Next's global types (next/types/global.d.ts) make NODE_ENV a required key of NodeJS.ProcessEnv,
// but a test that hands a script or a child process its own small env leaves NODE_ENV out on
// purpose. This types such an env as the ProcessEnv spawnSync and the scripts take, without
// adding the key (the cast tests/lane8111-helpers.ts makes inline).
export const processEnv = (vars: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  vars as NodeJS.ProcessEnv;
