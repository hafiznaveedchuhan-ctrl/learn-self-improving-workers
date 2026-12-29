// Only the cloudflare.config.ts files may import this. Cloudflare's Vite plugin refuses to serve any file that a config
// has imported, so a Worker that imports it too would not start on this computer. That is why it stands apart from faults.ts,
// and why the pattern stands in both files. shared/test/faults.test.ts holds the two to the same answers.
const LOCAL = /^http:\/\/localhost:\d{2,5}$/;

/** The value of FAULTS that a part's cloudflare.config.ts may use. A production build with the setting stops here. */
export function settingFor(production: boolean, wanted = ""): string {
  if (wanted === "") return "";
  if (production) throw new Error("FAULTS is set. Faults on purpose never go to production: unset it and build again.");
  if (!LOCAL.test(wanted)) throw new Error("FAULTS is the address of the faults server on this computer, such as http://localhost:8793.");
  return wanted;
}
