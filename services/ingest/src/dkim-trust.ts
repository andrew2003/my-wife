import type { DnsResolver } from "./dkim";

export type DkimEnvironment = "development" | "test" | "production";

export type DkimResolverOptions = {
  env: DkimEnvironment;
  /** DNS name to TXT record; only ever served when `env` is `test`. */
  testRecords: Record<string, string>;
  /** The real resolver used for everything else. */
  fallback: DnsResolver;
};

/**
 * Resolver for DKIM key lookups. The test-only key records are honored in the
 * test environment alone; in every other environment they do not exist, so a
 * mail signed with the test key can never pass.
 */
export function createDkimResolver(opts: DkimResolverOptions): DnsResolver {
  return async (name, rr) => {
    if (opts.env === "test" && rr === "TXT") {
      const record = opts.testRecords[name.toLowerCase()];
      if (record !== undefined) return [[record]];
    }
    return opts.fallback(name, rr);
  };
}
