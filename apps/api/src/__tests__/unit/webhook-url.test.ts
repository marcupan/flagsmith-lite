import { describe, expect, it } from "vitest";

import { checkWebhookUrl } from "../../webhook-url.js";

const strict = { allowPrivate: false };

describe("checkWebhookUrl", () => {
  it.each([
    "https://example.com/hook",
    "http://hooks.partner.io:8080/in",
    "https://93.184.216.34/hook",
    "https://[2606:4700::1111]/hook",
  ])("accepts public target %s", (url) => {
    expect(checkWebhookUrl(url, strict)).toEqual({ ok: true });
  });

  it.each([
    ["loopback", "http://127.0.0.1:5432/"],
    ["localhost name", "http://localhost:9999/hook"],
    ["localhost subdomain", "http://api.localhost/hook"],
    ["cloud metadata", "http://169.254.169.254/latest/meta-data/"],
    ["RFC1918 10/8", "http://10.0.0.5/hook"],
    ["RFC1918 172.16/12", "http://172.20.1.1/hook"],
    ["RFC1918 192.168/16", "http://192.168.1.10/hook"],
    ["CGNAT", "http://100.64.0.1/hook"],
    ["decimal-encoded loopback", "http://2130706433/hook"],
    ["IPv6 loopback", "http://[::1]/hook"],
    ["IPv6 unique-local", "http://[fd00::1]/hook"],
    ["IPv4-mapped IPv6", "http://[::ffff:10.0.0.1]/hook"],
    ["internal DNS zone", "http://db.railway.internal/hook"],
    ["trailing-dot localhost", "http://localhost./hook"],
    ["upper-case trailing-dot internal", "http://DB.Railway.Internal./hook"],
  ])("rejects %s", (_label, url) => {
    const result = checkWebhookUrl(url, strict);
    expect(result.ok).toBe(false);
  });

  it.each([
    ["non-http scheme", "file:///etc/passwd"],
    ["credentials in URL", "https://user:pass@example.com/hook"],
    ["garbage", "not-a-url"],
  ])("rejects %s even when private targets are allowed", (_label, url) => {
    expect(checkWebhookUrl(url, { allowPrivate: true }).ok).toBe(false);
  });

  it("allows private targets when explicitly enabled (local dev)", () => {
    expect(checkWebhookUrl("http://localhost:5678/webhook", { allowPrivate: true })).toEqual({
      ok: true,
    });
  });
});
