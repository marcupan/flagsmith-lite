/**
 * Webhook URL policy — blocks SSRF via subscription URLs.
 *
 * The worker POSTs to whatever URL a subscription holds, from inside our
 * network. Without a policy, anyone with an API key can aim it at internal
 * services (Postgres admin UIs, the cloud metadata endpoint at
 * 169.254.169.254, localhost ports) and use the worker as a proxy.
 *
 * Scope of this check: the literal host in the URL. A public hostname that
 * *resolves* to a private address (DNS rebinding) is not caught here — that
 * needs a resolve-and-pin step at send time (tracked for Phase D). Redirects
 * are closed separately: the worker sends with `redirect: "manual"`.
 *
 * Pure module (no I/O) so the policy is unit-testable.
 */
import { BlockList, isIP } from "node:net";

const privateRanges = new BlockList();
// IPv4: "this network", private, CGNAT, loopback, link-local (cloud metadata), multicast+
privateRanges.addSubnet("0.0.0.0", 8, "ipv4");
privateRanges.addSubnet("10.0.0.0", 8, "ipv4");
privateRanges.addSubnet("100.64.0.0", 10, "ipv4");
privateRanges.addSubnet("127.0.0.0", 8, "ipv4");
privateRanges.addSubnet("169.254.0.0", 16, "ipv4");
privateRanges.addSubnet("172.16.0.0", 12, "ipv4");
privateRanges.addSubnet("192.168.0.0", 16, "ipv4");
privateRanges.addSubnet("224.0.0.0", 3, "ipv4");
// IPv6: unspecified, loopback, unique-local, link-local
privateRanges.addAddress("::", "ipv6");
privateRanges.addAddress("::1", "ipv6");
privateRanges.addSubnet("fc00::", 7, "ipv6");
privateRanges.addSubnet("fe80::", 10, "ipv6");

/** Hostnames that always point inside: localhost and internal DNS zones. */
const INTERNAL_HOST_RE = /(^|\.)(localhost|internal|local)$/i;

export type WebhookUrlCheck = { ok: true } | { ok: false; reason: string };

function isPrivateAddress(host: string): boolean {
  const family = isIP(host);
  if (family === 0) {
    return false;
  }

  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:10.0.0.1) — check the embedded IPv4 address.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(host);
    if (mapped) {
      return privateRanges.check(mapped[1], "ipv4");
    }

    return privateRanges.check(host, "ipv6");
  }

  return privateRanges.check(host, "ipv4");
}

export function checkWebhookUrl(raw: string, opts: { allowPrivate: boolean }): WebhookUrlCheck {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "not a valid URL" };
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: "only http and https are allowed" };
  }

  if (url.username || url.password) {
    return { ok: false, reason: "credentials in the URL are not allowed" };
  }

  if (opts.allowPrivate) {
    return { ok: true };
  }

  // WHATWG URL already normalises tricks like http://2130706433/ → 127.0.0.1;
  // IPv6 hosts come bracketed ([::1]).
  // A trailing dot ("localhost.") is the same name in DNS — strip it first.
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "")
    .toLowerCase();

  if (INTERNAL_HOST_RE.test(host) || isPrivateAddress(host)) {
    return { ok: false, reason: "private and internal addresses are not allowed" };
  }

  return { ok: true };
}
