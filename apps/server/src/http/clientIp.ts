/** The visitor's address: the remote address, or `hops` entries from the right of X-Forwarded-For. */
export function clientIp(
  remoteAddress: string | undefined,
  forwardedFor: string | string[] | undefined,
  hops: number,
): string {
  const header = Array.isArray(forwardedFor) ? forwardedFor.join(",") : (forwardedFor ?? "");
  const forwarded = header
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  // Closest hop first: the socket peer, then X-Forwarded-For read right to left.
  const chain = [remoteAddress ?? "", ...forwarded.reverse()];

  // Trust `hops` proxies. If the chain is shorter, use the furthest address we have.
  return chain[Math.min(hops, chain.length - 1)] ?? "";
}
