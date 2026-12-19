// The tick worker bundle's stand-in for Next's runtime (build.mjs): the worker runs outside any
// request, so the request stores are empty and anything that needs a request throws if reached.
const vercelOnly = (name) => () => {
  throw new Error(`${name}: Next's runtime, not on the tick worker`);
};
const emptyStore = { getStore: () => undefined };

export const after = vercelOnly("after");
export const cookies = vercelOnly("cookies");
export const headers = vercelOnly("headers");
export const redirect = vercelOnly("redirect");
export const notFound = vercelOnly("notFound");
export const workAsyncStorage = emptyStore;
export const actionAsyncStorage = emptyStore;
export const workUnitAsyncStorage = emptyStore;
export class NextResponse extends Response {}
export class NextRequest extends Request {}
