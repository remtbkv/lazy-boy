// The tick worker bundle's stand-in for src/lib/auth.ts (build.mjs): Auth.js and token-core's
// refresh stay on Vercel. The worker's tokens come from the lease (lease-client.ts); a call here
// means some path reached for a refresh the Zenbook must never make.
const vercelOnly = (name) => () => {
  throw new Error(`${name}: Vercel only, the tick worker leases tokens`);
};

export const tokenForTick = vercelOnly("tokenForTick");
export const getValidAccessTokenFor = vercelOnly("getValidAccessTokenFor");
export const spotifyAccessTokenFor = vercelOnly("spotifyAccessTokenFor");
export const auth = vercelOnly("auth");
export const signIn = vercelOnly("signIn");
export const signOut = vercelOnly("signOut");
export const handlers = { GET: vercelOnly("handlers.GET"), POST: vercelOnly("handlers.POST") };
