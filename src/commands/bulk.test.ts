import { describe, expect, it } from "vitest";
import { JOB_OPERATION } from "./bulk.js";

/**
 * P3-149: `zinnector bulk` runs a durable bulk job, so each old verb must name a real
 * `BulkOperation`. `block_ip` is the one the retired in-request picker used to run.
 */
describe("zinnector bulk verb mapping", () => {
  it("maps block_ip to the clear_ip_blocks job operation", () => {
    expect(JOB_OPERATION["block_ip"]).toBe("clear_ip_blocks");
  });

  it("keeps cache_purge and malware_scan and drops sitemap (no successor)", () => {
    expect(JOB_OPERATION["cache_purge"]).toBe("cdn_purge");
    expect(JOB_OPERATION["malware_scan"]).toBe("malware_scan");
    expect(JOB_OPERATION["sitemap"]).toBeUndefined();
  });
});
