import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { Final } from "./again.ts";

// One credential for the connector, held for one owner at one company. The host adds it to the
// session's calls itself. No API returns it, and the model, the events and the portal never see it.

export const Credential = z.discriminatedUnion("type", [
  /** A person's: what the portal got after they consented. */
  z.strictObject({ type: z.literal("refresh_token"), access_token: z.string().min(1), expires_at: z.number(), refresh_token: z.string().min(1), client_id: z.string().min(1), client_secret: z.string().min(1) }),
  /** The worker's own, for one company. */
  z.strictObject({ type: z.literal("client_credentials"), client_id: z.string().min(1), client_secret: z.string().min(1) }),
]);
export type Credential = z.infer<typeof Credential>;

export const NewVault = z.strictObject({
  org_id: z.string().min(1).max(100),
  /** A user id, or "service" for the worker itself. */
  owner: z.string().min(1).max(100),
  credential: Credential,
  /** Every stored credential has an end date. The host never uses it after that. */
  ends_at: z.iso.datetime(),
});
export type NewVault = z.infer<typeof NewVault>;
const LONGEST_DAYS = 90;

export interface VaultInfo {
  org_id: string;
  owner: string;
  type: Credential["type"];
  ends_at: string;
  /** Set once the connector has refused the credential. Only a new sign-in helps. */
  ended?: string;
}
export type TokenResult = { ok: true; token: string } | { ok: false; ended: boolean; reason: string };

/** The credential can't be used again, so the person must sign in again. */
export class CredentialEnded extends Final {}

const TokenReply = z.object({ access_token: z.string().min(1), expires_in: z.number().positive(), refresh_token: z.string().optional() });
interface Sealed {
  iv: Uint8Array;
  data: ArrayBuffer;
}

export class Vault extends DurableObject<Env> {
  private renewing: Promise<TokenResult> | undefined;

  async put(id: string, vault: NewVault): Promise<VaultInfo | undefined> {
    const old = this.info();
    // A vault never moves to another person or company.
    if (old && (old.org_id !== vault.org_id || old.owner !== vault.owner)) return undefined;
    const end = Date.parse(vault.ends_at);
    if (end <= Date.now() || end > Date.now() + LONGEST_DAYS * 86_400_000) throw new Error(`ends_at must be in the next ${LONGEST_DAYS} days.`);
    const info: VaultInfo = { org_id: vault.org_id, owner: vault.owner, type: vault.credential.type, ends_at: vault.ends_at };
    this.ctx.storage.kv.put("id", id);
    await this.seal(vault.credential);
    this.ctx.storage.kv.delete("token");
    this.ctx.storage.kv.put("info", info);
    // The credential is deleted on its end date, used or not.
    await this.ctx.storage.setAlarm(end);
    return info;
  }

  info(): VaultInfo | undefined {
    return this.ctx.storage.kv.get<VaultInfo>("info");
  }

  async remove(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  alarm(): void {
    this.end("its end date has passed");
  }

  /** A token that lasts at least another minute. Two callers at once share one renewal, because a refresh token works once. */
  async token(mcpUrl: string): Promise<TokenResult> {
    const info = this.info();
    if (!info) return { ok: false, ended: true, reason: "there is no such credential" };
    if (!info.ended && Date.parse(info.ends_at) <= Date.now()) this.end("its end date has passed");
    const ended = this.info()!.ended;
    if (ended) return { ok: false, ended: true, reason: ended };
    this.renewing ??= this.renew(mcpUrl).finally(() => (this.renewing = undefined));
    return this.renewing;
  }

  private async renew(mcpUrl: string): Promise<TokenResult> {
    const held = await this.open();
    if (held.type === "refresh_token" && held.expires_at > Date.now() + 60_000) return { ok: true, token: held.access_token };
    if (held.type === "client_credentials") {
      const kept = this.ctx.storage.kv.get<{ sealed: Sealed; until: number }>("token");
      if (kept && kept.until > Date.now() + 60_000) return { ok: true, token: await this.decrypt(kept.sealed) };
    }
    const response = await fetch(new URL("/api/auth/oauth2/token", mcpUrl), {
      method: "POST",
      body: new URLSearchParams({
        client_id: held.client_id,
        client_secret: held.client_secret,
        resource: mcpUrl,
        ...(held.type === "refresh_token" ? { grant_type: "refresh_token", refresh_token: held.refresh_token } : { grant_type: "client_credentials" }),
      }),
      signal: AbortSignal.timeout(15_000),
      redirect: "manual",
    }).catch(() => undefined);
    if (!response || response.status === 429 || response.status >= 500) return { ok: false, ended: false, reason: "the connector could not renew the credential" };
    // The reply's body can echo what was sent, so only the status is kept.
    if (!response.ok) {
      const reason = `the connector refused to renew it (HTTP ${response.status})`;
      this.end(reason);
      return { ok: false, ended: true, reason };
    }
    const reply = TokenReply.parse(await response.json());
    const until = Date.now() + reply.expires_in * 1000;
    if (held.type === "refresh_token") await this.seal({ ...held, access_token: reply.access_token, expires_at: until, refresh_token: reply.refresh_token ?? held.refresh_token });
    else this.ctx.storage.kv.put("token", { sealed: await this.encrypt(reply.access_token), until });
    return { ok: true, token: reply.access_token };
  }

  private end(reason: string): void {
    const info = this.info();
    if (!info) return;
    this.ctx.storage.kv.delete("credential");
    this.ctx.storage.kv.delete("token");
    this.ctx.storage.kv.put("info", { ...info, ended: reason });
  }

  private async key(): Promise<CryptoKey> {
    if (!/^[0-9a-f]{64}$/.test(this.env.VAULT_KEY)) throw new Error("VAULT_KEY must be 64 hex characters.");
    return crypto.subtle.importKey("raw", Uint8Array.fromHex(this.env.VAULT_KEY), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  /** The vault's id is bound in, so one vault's bytes can't be read as another's. */
  private get bound() {
    return new TextEncoder().encode(this.ctx.storage.kv.get<string>("id"));
  }
  private async encrypt(value: string): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    return { iv, data: await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: this.bound }, await this.key(), new TextEncoder().encode(value)) };
  }
  private async decrypt({ iv, data }: Sealed): Promise<string> {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: this.bound }, await this.key(), data));
  }
  private async seal(credential: Credential): Promise<void> {
    this.ctx.storage.kv.put("credential", await this.encrypt(JSON.stringify(credential)));
  }
  private async open(): Promise<Credential> {
    return Credential.parse(JSON.parse(await this.decrypt(this.ctx.storage.kv.get<Sealed>("credential")!)));
  }
}
