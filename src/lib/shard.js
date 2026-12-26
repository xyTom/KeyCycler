export function isValidHex2(s) {
  return typeof s === "string" && /^[0-9a-f]{2}$/.test(s);
}

// An odd stride visits every slot in the 256-shard address space before
// repeating. Different Worker isolates choose independently.
let shardCursor;
let shardStride;
export function nextShardHex() {
  if (shardCursor === undefined) {
    const [start, stride] = crypto.getRandomValues(new Uint8Array(2));
    shardCursor = start;
    shardStride = stride | 1;
  }
  const n = shardCursor;
  shardCursor = (n + shardStride) & 255;
  return n.toString(16).padStart(2, "0");
}

export function shardUpperBound(shardHex) {
  if (shardHex === "ff") return "g"; // greater than any hex prefix
  const n = parseInt(shardHex, 16) + 1;
  return n.toString(16).padStart(2, "0");
}

export function extractShardFromKeyId(keyId) {
  if (typeof keyId !== "string" || keyId.length < 2) return null;
  const shard = keyId.slice(0, 2).toLowerCase();
  return isValidHex2(shard) ? shard : null;
}
