// Login session.
//
// Login, with an API key or a wallet signature:
//   POST {edge}/auth/api_key/login {"api_key": ...}
//   POST {edge}/auth/wallet/login {"address": ..., "signature": <WalletLogin by that wallet>}
//   -> Set-Cookie: gravity=...; Expires=...
//   -> X-Grvt-Account-Id header, which gateways check as a sticky-session token
// Both go on every authenticated REST call and on the WS handshake. A WS connection keeps the
// session it was opened with, so the runtime re-logs in before expiry and moves sockets over.
// Node only: browsers neither expose Set-Cookie nor let code set Cookie headers.

import * as behavior from "../generated/behavior.js";
import { CallDeadline } from "./deadline.js";
import { ApiError, ConfigError, TransportError } from "./errors.js";
import type { HttpResponse, HttpTransport } from "./http.js";
import { logDebug } from "./log.js";

export const COOKIE_NAME = "gravity";
export const ACCOUNT_HEADER = "X-Grvt-Account-Id";
export const LOGIN_PATH = "/auth/api_key/login";
/** Used when the cookie carries no expiry. */
export const DEFAULT_TTL_S = behavior.SESSION_DEFAULT_LIFETIME_MS / 1000;
/** Re-login at this share of the cookie lifetime. */
export const REFRESH_AT = behavior.SESSION_RENEW_AT;
const LOGIN_RPC = "auth/api_key/login";

/** How a session logs in: the edge URL, the RPC name for errors, and a fresh request body per login. */
export interface Login {
  url: string;
  rpc: string;
  body: () => Promise<string>;
  /** Failed logins that a retry with a fresh body can fix (beyond 5xx and 429, which always retry). */
  retryable?: (status: number, message: string) => boolean;
}

/** API-key login. The key stays inside the closure, out of logs and inspect output. */
export function apiKeyLogin(edgeUrl: string, apiKey: string): Login {
  return {
    url: edgeUrl + LOGIN_PATH,
    rpc: LOGIN_RPC,
    body: async () => JSON.stringify({ api_key: apiKey }),
  };
}

export const NO_SESSION =
  "this call needs a session: pass `apiKey`, or `walletLogin: true` with a `signer`, to the client";

const nowS = () => Date.now() / 1000;
const inspectSymbol = Symbol.for("nodejs.util.inspect.custom");

/**
 * The logged-in session, for requests the SDK doesn't cover (from `client.session()`). `headers` holds the
 * session cookie, a secret: console.log, util.inspect and JSON.stringify show it as `<redacted>`, but a copy
 * made with `{...headers}` doesn't.
 */
export interface SessionInfo {
  /** `Cookie` and `X-Grvt-Account-Id`, ready to send. */
  readonly headers: Readonly<Record<string, string>>;
  readonly accountId: string | undefined;
  /** The funding (main) account address the login returned. */
  readonly fundingAccountAddress: string | undefined;
}

/** Hides the cookie from JSON.stringify and inspect. On the prototype, not own keys: `Headers` and fetch reject symbol keys. */
const redactedProto = {
  toJSON(this: Record<string, string>): Record<string, string> {
    return { ...this, ...(this.Cookie ? { Cookie: "<redacted>" } : {}) };
  },
  [inspectSymbol](this: Record<string, string>): Record<string, string> {
    return redactedProto.toJSON.call(this);
  },
};

/** The headers as plain own keys, with the redacting hooks inherited; `{...headers}` copies only the headers. */
function redactedHeaders(headers: Record<string, string>): Readonly<Record<string, string>> {
  return Object.freeze(Object.assign(Object.create(redactedProto), headers));
}

/** The current login. console.log, util.inspect and JSON.stringify show the cookie as `<redacted>`. */
export class Session {
  cookie: string | undefined;
  accountId: string | undefined;
  issuedAt = 0;
  expiresAt = 0;
  /** Bumps on every successful login. */
  generation = 0;
  fundingAccountAddress: string | undefined;
  #login: Login | undefined;
  private inflight: Promise<void> | undefined;

  /** `login` undefined: no session; calls that need one throw ConfigError. */
  constructor(
    login: Login | undefined,
    private readonly http: HttpTransport,
    private readonly attemptTimeoutMs = behavior.HTTP_ATTEMPT_TIMEOUT_MS,
    private readonly signal?: AbortSignal,
  ) {
    this.#login = login;
  }

  get enabled(): boolean {
    return this.#login !== undefined;
  }

  /** What JSON.stringify and console.log show: everything but the cookie value. */
  toJSON(): Record<string, unknown> {
    return {
      enabled: this.enabled,
      cookie: this.cookie === undefined ? undefined : "<redacted>",
      accountId: this.accountId,
      issuedAt: this.issuedAt,
      expiresAt: this.expiresAt,
      generation: this.generation,
      fundingAccountAddress: this.fundingAccountAddress,
    };
  }

  [inspectSymbol](): Record<string, unknown> {
    return this.toJSON();
  }

  /** Wall-clock seconds at which a re-login should happen. */
  get refreshDue(): number {
    return this.issuedAt + (this.expiresAt - this.issuedAt) * REFRESH_AT;
  }

  /** Cookie and account headers for an authenticated call (empty before login). */
  headers(): Record<string, string> {
    if (!this.cookie) return {};
    const h: Record<string, string> = { Cookie: `${COOKIE_NAME}=${this.cookie}` };
    if (this.accountId) h[ACCOUNT_HEADER] = this.accountId;
    return h;
  }

  /** The current session as a SessionInfo; its headers are a copy. */
  info(): SessionInfo {
    return Object.freeze({
      headers: redactedHeaders(this.headers()),
      accountId: this.accountId,
      fundingAccountAddress: this.fundingAccountAddress,
    });
  }

  private fresh(): boolean {
    return this.cookie !== undefined && nowS() < this.refreshDue;
  }

  /** Log in if there is no fresh session. Concurrent callers share one login. */
  async ensure(): Promise<void> {
    if (!this.enabled || this.fresh()) return;
    await this.login();
  }

  /** Log in now. Concurrent callers share one login. */
  login(): Promise<void> {
    this.inflight ??= this.doLogin().finally(() => (this.inflight = undefined));
    return this.inflight;
  }

  /**
   * The login body, under the same attempt timeout and abort signal as the POST. A wallet signer that never
   * answers would otherwise hold the shared login, and every authenticated call, forever.
   */
  private async body(login: Login): Promise<string> {
    const deadline = new CallDeadline(this.attemptTimeoutMs, this.signal ? [this.signal] : []);
    try {
      return await deadline.wait(login.body());
    } catch (e) {
      if (e !== deadline.signal.reason) throw e;
      throw new TransportError(
        this.signal?.aborted
          ? "login cancelled while signing"
          : `the signer gave no login signature within ${this.attemptTimeoutMs}ms`,
        login.rpc,
        false,
        e,
      );
    } finally {
      deadline.close();
    }
  }

  private async doLogin(): Promise<void> {
    const login = this.#login;
    if (login === undefined) throw new ConfigError(NO_SESSION);
    const resp = await this.http.post(
      login.url,
      await this.body(login),
      { "Content-Type": "application/json" },
      this.attemptTimeoutMs,
      this.signal,
    );
    if (resp.status !== 200) {
      let msg = "login failed";
      try {
        // API-key login replies {"error"}, wallet login {"message"}.
        const parsed = JSON.parse(resp.body);
        msg = parsed?.error ?? parsed?.message ?? msg;
      } catch {
        // not JSON
      }
      // 401/403 are permanent until the user fixes the key, so reconnect loops stop on them, unless the
      // login says a fresh body fixes this one.
      const retryable =
        resp.status >= 500 || resp.status === 429 || (login.retryable?.(resp.status, msg) ?? false);
      throw new ApiError(1000, msg, resp.status, login.rpc, retryable);
    }
    const { cookie, expires } = parseCookie(resp);
    if (!cookie)
      throw new ApiError(
        1000,
        "login response had no gravity cookie (in a browser, Set-Cookie is not readable)",
        resp.status,
        login.rpc,
        false,
      );
    let funding: string | undefined;
    try {
      funding = JSON.parse(resp.body)?.funding_account_address;
    } catch {
      // not JSON
    }
    const t = nowS();
    this.cookie = cookie;
    this.accountId = resp.headers[ACCOUNT_HEADER.toLowerCase()];
    this.issuedAt = t;
    this.expiresAt = expires !== undefined && expires > t ? expires : t + DEFAULT_TTL_S;
    this.generation++;
    this.fundingAccountAddress = funding;
    logDebug(
      `logged in, session generation ${this.generation} valid for ${Math.round(this.expiresAt - t)}s`,
    );
  }
}

/** The gravity cookie value and its expiry (wall-clock seconds) from Set-Cookie lines. */
export function parseCookie(resp: Pick<HttpResponse, "setCookies">): {
  cookie?: string;
  expires?: number;
} {
  for (const line of resp.setCookies) {
    const [first, ...attrs] = line.split(";").map((s) => s.trim());
    if (!first?.startsWith(`${COOKIE_NAME}=`)) continue;
    let expires: number | undefined;
    for (const a of attrs) {
      const i = a.indexOf("=");
      const k = (i < 0 ? a : a.slice(0, i)).toLowerCase();
      const v = i < 0 ? "" : a.slice(i + 1).trim();
      if (k === "max-age" && v !== "" && !Number.isNaN(Number(v))) {
        expires = nowS() + Number(v);
        break;
      }
      if (k === "expires" && expires === undefined) {
        const ms = Date.parse(v);
        if (!Number.isNaN(ms)) expires = ms / 1000;
      }
    }
    return { cookie: first.slice(COOKIE_NAME.length + 1), expires };
  }
  return {};
}
