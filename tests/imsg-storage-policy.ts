import type { InboundStoragePolicy } from "../src/channels/inbound-storage.js";

/** Storage limits small enough to reach, on a disk with room unless told otherwise. */
export const policy = ({ ownerMax = 1 << 30, groupMax = 1 << 30, groupDay, free = 1e12 }: { ownerMax?: number; groupMax?: number; groupDay?: number; free?: number } = {}): InboundStoragePolicy => ({
  owner: { maxFileBytes: ownerMax, reserveBytes: 1000, reserveShare: 1 },
  group: { maxFileBytes: groupMax, maxDayBytes: groupDay, reserveBytes: 1000, reserveShare: 1 },
  disk: async () => ({ freeBytes: free, totalBytes: 2e12 }),
});
