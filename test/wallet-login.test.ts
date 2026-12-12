// Wallet login: a client with `walletLogin: true` logs in by signing WalletLogin with its signer, against a
// fake edge.

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  checkSignature,
  ConfigError,
  type Event,
  Grvt,
  grvtDomain,
  PrivateKeySigner,
  type Signer,
  signing,
  TransportError,
} from "../src/index.js";
import { checkViolations, type Encoding, ENCODINGS, FakeHttp } from "./fakes.js";

const KEY = "0x" + "11".repeat(32);
const WALLET_PATH = "/auth/wallet/login";
const API_KEY_PATH = "/auth/api_key/login";
const MAIN = "0x0c3e7b0a6c8a1b2d3e4f5a6b7c8d9e0f1a2b3c4d";

const https: FakeHttp[] = [];
const clients: Grvt[] = [];

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  checkViolations(https);
});

const walletReply = (cookie: string) => ({
  status: 200,
  setCookies: [`gravity=${cookie}; Path=/`],
  headers: { "x-grvt-account-id": "acc-w" },
  body: JSON.stringify({ funding_account_address: MAIN }),
});

type Opts = {
  apiKey?: string;
  signer?: boolean | Signer;
  walletLogin?: boolean;
  httpAttemptTimeoutMs?: number;
};

function setup(encoding: Encoding, opts: Opts = { walletLogin: true }) {
  const http = new FakeHttp({ lite: encoding === "lite" });
  https.push(http);
  http.on(WALLET_PATH, walletReply("wallet-cookie-1; Max-Age=3600"));
  const signer = typeof opts.signer === "object" ? opts.signer : new PrivateKeySigner(KEY);
  const events: Event[] = [];
  const c = new Grvt({
    encoding,
    http,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.signer === false ? {} : { signer }),
    ...(opts.walletLogin !== undefined ? { walletLogin: opts.walletLogin } : {}),
    ...(opts.httpAttemptTimeoutMs !== undefined
      ? { httpAttemptTimeoutMs: opts.httpAttemptTimeoutMs }
      : {}),
    onEvent: (e) => events.push(e),
  });
  clients.push(c);
  return { c, http, signer, events };
}

/** A wallet that signs, throws, or never answers, as the test says. */
class FlakySigner implements Signer {
  readonly #key = new PrivateKeySigner(KEY);
  readonly address = this.#key.address;
  mode: "sign" | "throw" | "hang" = "sign";
  calls = 0;
  signTyped(...args: Parameters<Signer["signTyped"]>) {
    this.calls++;
    if (this.mode === "hang") return new Promise<never>(() => {});
    if (this.mode === "throw") return Promise.reject(new Error("wallet unplugged"));
    return this.#key.signTyped(...args);
  }
}

/** Checks that a sent wallet-login body is a valid WalletLogin signature by `address`. */
function expectSignedBy(body: string, address: string) {
  const sent = JSON.parse(body);
  expect(Object.keys(sent).sort()).toEqual(["address", "signature"]);
  expect(sent.address.toLowerCase()).toBe(address);
  const sig = sent.signature;
  expect(sig.signer).toBe(address);
  expect(sig.chain_id).toBe("326");
  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const expiration = BigInt(sig.expiration);
  expect(expiration > nowNs).toBe(true);
  expect(expiration <= nowNs + 5n * 60n * 1_000_000_000n).toBe(true); // the server's window
  const digest = signing.EIP712_WALLET_LOGIN.digest(grvtDomain(326), {
    signer: address,
    nonce: sig.nonce,
    expiration,
  });
  expect(checkSignature(digest, sig, address)).toBeUndefined();
  return sig as { nonce: number; r: string };
}

describe.each(ENCODINGS)("wallet login (%s)", (encoding) => {
  it("signs WalletLogin with the signer, posts it to the edge, and stores the session", async () => {
    const { c, http, signer } = setup(encoding);
    await Promise.all([
      c.subAccountSummary({ sub_account_id: "1" }),
      c.subAccountSummary({ sub_account_id: "2" }),
    ]);

    const logins = http.callsTo(WALLET_PATH);
    expect(logins).toHaveLength(1); // concurrent calls share one login
    expect(logins[0]!.url).toBe(`https://edge.testnet.grvt.io${WALLET_PATH}`);
    expect(logins[0]!.headers.Cookie).toBeUndefined();
    expectSignedBy(logins[0]!.body, signer.address);
    expect(http.callsTo(API_KEY_PATH)).toHaveLength(0);

    const s = c.runtime.session;
    expect(s.cookie).toBe("wallet-cookie-1");
    expect(s.accountId).toBe("acc-w");
    expect(s.fundingAccountAddress).toBe(MAIN);
    expect(s.generation).toBe(1);
    expect(s.expiresAt - s.issuedAt).toBeCloseTo(3600, 0);
    for (const call of http.callsTo("/v1/account_summary"))
      expect(call.headers).toMatchObject({
        Cookie: "gravity=wallet-cookie-1",
        "X-Grvt-Account-Id": "acc-w",
      });
  });

  it("renews like an API-key session, with a fresh signature", async () => {
    const { c, http, signer, events } = setup(encoding);
    http.on(
      WALLET_PATH,
      walletReply("wallet-cookie-1; Max-Age=1"),
      walletReply("wallet-cookie-2; Max-Age=3600"),
    );
    await c.subAccountSummary({ sub_account_id: "1" });
    await expect.poll(() => c.runtime.session.generation, { timeout: 3000 }).toBe(2);

    const [first, second] = http
      .callsTo(WALLET_PATH)
      .map((l) => expectSignedBy(l.body, signer.address));
    expect(second!.r).not.toBe(first!.r); // the server rejects a reused (address, nonce)
    expect(c.runtime.session.cookie).toBe("wallet-cookie-2");
    expect(events.filter((e) => e.type === "session_rotated")).toHaveLength(1);
  });

  it("leaves API-key login unchanged: a signer alone never signs a login", async () => {
    const { c, http } = setup(encoding, { apiKey: "k" });
    await c.subAccountSummary({ sub_account_id: "1" });
    expect(JSON.parse(http.callsTo(API_KEY_PATH)[0]!.body)).toEqual({ api_key: "k" });
    expect(http.callsTo(WALLET_PATH)).toHaveLength(0);
    expect(c.runtime.session.cookie).toBe("cookie-1");

    const bare = setup(encoding, {});
    const err = await bare.c.subAccountSummary({ sub_account_id: "1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain("`walletLogin: true` with a `signer`");
    expect(bare.http.calls).toHaveLength(0);
  });

  it.each<[string, Opts, string]>([
    ["both logins", { apiKey: "k", walletLogin: true }, "not both"],
    ["wallet login without a signer", { signer: false, walletLogin: true }, "needs a `signer`"],
  ])("rejects %s when the client is built", (_, opts, message) => {
    expect(() => setup(encoding, opts)).toThrow(message);
    expect(() => setup(encoding, opts)).toThrow(ConfigError);
  });

  it("gives up on a signer that never answers, and logs in on the next call", async () => {
    const signer = new FlakySigner();
    signer.mode = "hang";
    const { c, http } = setup(encoding, { walletLogin: true, signer, httpAttemptTimeoutMs: 50 });
    const err = await c.subAccountSummary({ sub_account_id: "1" }).catch((e) => e);
    expect(err).toBeInstanceOf(TransportError);
    expect(err.message).toContain("signer gave no login signature within 50ms");
    expect(err.sent).toBe(false);
    expect(http.callsTo(WALLET_PATH)).toHaveLength(0);

    signer.mode = "sign";
    await c.subAccountSummary({ sub_account_id: "1" });
    expect(http.callsTo(WALLET_PATH)).toHaveLength(1);
    expect(c.runtime.session.cookie).toBe("wallet-cookie-1");
  });

  it("rejects every caller of a login whose signer throws, then logs in on the next call", async () => {
    const signer = new FlakySigner();
    signer.mode = "throw";
    const { c, http } = setup(encoding, { walletLogin: true, signer });
    const errs = await Promise.all([
      c.subAccountSummary({ sub_account_id: "1" }).catch((e) => e),
      c.subAccountSummary({ sub_account_id: "2" }).catch((e) => e),
    ]);
    for (const err of errs) expect(err.message).toContain("wallet unplugged");
    expect(signer.calls).toBe(1); // one shared login
    expect(http.callsTo(WALLET_PATH)).toHaveLength(0);
    expect(c.runtime.session.cookie).toBeUndefined();

    signer.mode = "sign";
    await c.subAccountSummary({ sub_account_id: "1" });
    expect(signer.calls).toBe(2);
    expect(c.runtime.session.generation).toBe(1);
  });

  it("warns when the signer throws on renewal, and renews on a later try", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const signer = new FlakySigner();
      const { c, http, events } = setup(encoding, { walletLogin: true, signer });
      (c.runtime as unknown as { sessionRetryDelayMs: number }).sessionRetryDelayMs = 0;
      http.on(
        WALLET_PATH,
        walletReply("wallet-cookie-1; Max-Age=1"),
        walletReply("wallet-cookie-2; Max-Age=3600"),
      );
      await c.subAccountSummary({ sub_account_id: "1" });
      signer.mode = "throw";
      await expect
        .poll(
          () => events.some((e) => e.type === "error" && e.error.includes("wallet unplugged")),
          {
            timeout: 3000,
          },
        )
        .toBe(true);
      expect(warn.mock.calls.some(([m]) => String(m).includes("session re-login failed"))).toBe(
        true,
      );
      expect(c.runtime.session.generation).toBe(1);

      signer.mode = "sign";
      await expect.poll(() => c.runtime.session.generation, { timeout: 3000 }).toBe(2);
      expect(c.runtime.session.cookie).toBe("wallet-cookie-2");
      expect(http.callsTo(WALLET_PATH)).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("reports the edge's reason when the wallet is refused, without retrying", async () => {
    const { c, http } = setup(encoding);
    http.on(WALLET_PATH, {
      status: 401,
      body: '{"status":401,"message":"wallet address not registered"}',
    });
    const err = await c.subAccountSummary({ sub_account_id: "1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.serverMessage).toBe("wallet address not registered");
    expect(err.rpc).toBe("auth/wallet/login");
    expect(err.status).toBe(401);
    expect(err.retryable).toBe(false);
    expect(http.callsTo(WALLET_PATH)).toHaveLength(1);
    expect(http.callsTo("/v1/account_summary")).toHaveLength(0);
  });

  it.each([
    [401, "signature expired"],
    [401, "signature already used"],
    [429, "too many requests"],
  ])("marks a %i %s as retryable: a fresh signature can fix it", async (status, message) => {
    const { c, http } = setup(encoding);
    http.on(WALLET_PATH, { status, body: JSON.stringify({ status, message }) });
    const err = await c.subAccountSummary({ sub_account_id: "1" }).catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.serverMessage).toBe(message);
    expect(err.retryable).toBe(true);
  });
});

describe.each(ENCODINGS)("client.session() (%s)", (encoding) => {
  it("logs in with the wallet and returns the headers, account and funding address", async () => {
    const { c, http } = setup(encoding);
    const [info, again] = await Promise.all([c.session(), c.session()]);
    expect(http.callsTo(WALLET_PATH)).toHaveLength(1); // shared login
    expect({ ...info.headers }).toEqual({
      Cookie: "gravity=wallet-cookie-1",
      "X-Grvt-Account-Id": "acc-w",
    });
    expect(info.accountId).toBe("acc-w");
    expect(info.fundingAccountAddress).toBe(MAIN);
    expect(again).toEqual(info);

    await c.session(); // fresh: no new login
    expect(http.callsTo(WALLET_PATH)).toHaveLength(1);
  });

  it("logs in with the API key the same way", async () => {
    const { c, http } = setup(encoding, { apiKey: "k" });
    const info = await c.session();
    expect(http.callsTo(API_KEY_PATH)).toHaveLength(1);
    expect(info.headers.Cookie).toBe("gravity=cookie-1");
    expect(info.headers["X-Grvt-Account-Id"]).toBe(info.accountId);
  });

  it("hides the cookie from console.log and JSON, not from a copy", async () => {
    const { inspect } = await import("node:util");
    const { c } = setup(encoding);
    const info = await c.session();
    for (const shown of [inspect(info, { depth: 5 }), JSON.stringify(info)]) {
      expect(shown).not.toContain("wallet-cookie-1");
      expect(shown).toContain("<redacted>");
      expect(shown).toContain("acc-w");
    }
    expect(Object.keys(info.headers)).toEqual(["Cookie", "X-Grvt-Account-Id"]);
    expect(Object.isFrozen(info.headers)).toBe(true);
  });

  it("gives headers that Headers and fetch accept as they are", async () => {
    const { c } = setup(encoding);
    const { headers } = await c.session();
    const h = new Headers(headers);
    expect(h.get("cookie")).toBe("gravity=wallet-cookie-1");
    expect(h.get("x-grvt-account-id")).toBe("acc-w");
    expect(() => new Request("http://localhost/", { headers })).not.toThrow();
  });

  it("throws ConfigError, without a request, when the client has no login", async () => {
    const { c, http } = setup(encoding, {});
    const err = await c.session().catch((e) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain("this call needs a session");
    expect(http.calls).toHaveLength(0);
  });
});
