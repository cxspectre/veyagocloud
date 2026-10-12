/* The database calls wallet-pass makes, as plain PostgREST requests with the service role key.
 *
 * Why not supabase-js: these few RPCs are all the function needs, and every npm package loaded
 * here runs in the same process as the card's health details and the service role key. A fetch is
 * all supabase-js would have done (same URL, same apikey and Authorization headers), without its
 * dependency tree, whose versions only a lockfile could pin.
 *
 * Pure (fetch passed in), no imports; tested with node --test (wallet-pass-flow.test.js).
 */

export type Rpc = (fn: string, args: Record<string, unknown>) => Promise<unknown>;
type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<Response>;

/** Calls public.<fn>(args) and returns its JSON result. An error says only which call failed and
    its HTTP status: PostgREST's message can quote the arguments, and nothing quoted is logged. */
export function postgrestRpc(fetchImpl: Fetch, supabaseUrl: string, serviceKey: string): Rpc {
  const base = supabaseUrl.replace(/\/+$/, '') + '/rest/v1/rpc/';
  return async (fn, args) => {
    if (!/^[a-z_][a-z0-9_]*$/.test(fn)) throw new Error('not a function name');
    const res = await fetchImpl(base + fn, {
      method: 'POST',
      headers: {
        apikey: serviceKey,
        Authorization: 'Bearer ' + serviceKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(args),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error('rpc ' + fn + ' failed: ' + res.status);
    }
    return res.json();
  };
}
