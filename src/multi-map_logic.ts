/** The values under each key, in the order they are given. */
export function multiMapOf<K, V>(
  pairs: Iterable<readonly [key: K, value: V]>,
): ReadonlyMap<K, readonly V[]> {
  const map = new Map<K, V[]>();
  for (const [key, value] of pairs) {
    const existing = map.get(key);
    if (existing === undefined) {
      map.set(key, [value]);
    } else {
      existing.push(value);
    }
  }
  return map;
}
