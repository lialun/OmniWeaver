import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';

/** Host-owned IPv4 wildcards and IPv4/IPv6 CIDRs. Never supplied by guest code. */
export function parseNetworkAllowlist(values: unknown): string[] {
  if (!Array.isArray(values) || values.length > 100)
    throw new Error('INVALID_NETWORK_ALLOWLIST');
  return [
    ...new Set(
      values.map((value) => {
        if (typeof value !== 'string' || value.length > 100)
          throw new Error('INVALID_NETWORK_ALLOWLIST');
        let rule = value.trim();
        if (rule.includes('*')) {
          const parts = rule.split('.');
          const first = parts.indexOf('*');
          if (
            parts.length !== 4 ||
            first < 1 ||
            parts.slice(first).some((p) => p !== '*') ||
            parts
              .slice(0, first)
              .some((p) => !/^(0|[1-9]\d{0,2})$/.test(p) || Number(p) > 255)
          )
            throw new Error('INVALID_NETWORK_ALLOWLIST');
          rule =
            parts.map((p) => (p === '*' ? '0' : p)).join('.') + '/' + first * 8;
        }
        try {
          if (!rule.includes('/')) {
            const address = ipaddr.parse(rule);
            return (
              address.toString() + '/' + (address.kind() === 'ipv4' ? 32 : 128)
            );
          }
          const [address, prefix] = ipaddr.parseCIDR(rule);
          return address.toString() + '/' + prefix;
        } catch {
          throw new Error('INVALID_NETWORK_ALLOWLIST');
        }
      }),
    ),
  ];
}

export function matchesNetworkAllowlist(
  address: string,
  rules: readonly string[],
): boolean {
  try {
    const parsed = ipaddr.process(address);
    // Metadata and link-local services cannot be enabled accidentally by a broad range.
    if (['100.100.100.200', 'fd00:ec2::254'].includes(parsed.toString()))
      return false;
    if (
      ['linkLocal', 'multicast', 'unspecified', 'broadcast'].includes(
        parsed.range(),
      )
    )
      return false;
    return rules.some((rule) => {
      const [network, prefix] = ipaddr.parseCIDR(rule);
      return parsed.kind() === network.kind() && parsed.match(network, prefix);
    });
  } catch {
    return false;
  }
}

export function isPublicAddress(address: string): boolean {
  try {
    return ipaddr.process(address).range() === 'unicast';
  } catch {
    return false;
  }
}

export interface Address {
  address: string;
  family: number;
}

/** The host supplies the route once, for both lookup and the resulting socket. */
export type DestinationResolver = (
  hostname: string,
  proxy?: string,
) => Promise<Address[]>;

export function systemLookup(hostname: string): Promise<Address[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

/** Validate every answer before selecting one address for the actual connection. */
export async function resolveDestination(
  hostname: string,
  rules: readonly string[],
  resolve: DestinationResolver = systemLookup,
  proxy?: string,
): Promise<Address> {
  const family = isIP(hostname);
  if (family) {
    if (!matchesNetworkAllowlist(hostname, rules))
      throw new Error('NETWORK_DENIED');
    return { address: hostname, family };
  }
  const addresses = await resolve(hostname, proxy);
  if (
    !addresses?.length ||
    addresses.some(
      (item) =>
        !isIP(item.address) ||
        isIP(item.address) !== item.family ||
        (!isPublicAddress(item.address) &&
          !matchesNetworkAllowlist(item.address, rules)),
    )
  )
    throw new Error('NETWORK_DENIED');
  return addresses.find((item) => item.family === 4) ?? addresses[0];
}
