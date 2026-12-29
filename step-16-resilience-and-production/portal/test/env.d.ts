// The bindings of actions/, whose real code the portal's tests run. The portal itself has none of these.
declare namespace Cloudflare {
  interface Env {
    HOST_ACTIONS_KEY: string;
    ACCOUNTING_KEY: string;
    ACCOUNTING_URL: string;
  }
}
/** A file of another part, as its text. */
declare module "*?raw" {
  const text: string;
  export default text;
}
