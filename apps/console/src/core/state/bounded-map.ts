/** Insertion-ordered LRU map: every `set` refreshes recency and the oldest entries beyond `limit` are evicted. */
export class BoundedMap<K, V> extends Map<K, V> {
	private readonly limit: number; private readonly onEvict?: (value: V) => void;
	constructor(limit: number, onEvict?: (value: V) => void) { super(); this.limit = limit; this.onEvict = onEvict; }
	override set(key: K, value: V): this {
		super.delete(key);
		super.set(key, value);
		while (this.size && this.size > this.limit) {
			const [oldest, evicted] = this.entries().next().value!;
			super.delete(oldest);
			this.onEvict?.(evicted);
		}
		return this;
	}
}
