/**
 * TieredDriver — two-tier cache composing an L1 (in-process, e.g.
 * {@link MemoryDriver}) and an L2 (distributed, e.g. {@link RedisDriver}).
 *
 * Reads go L1 → L2 → miss, promoting an L2 hit back into L1. Writes are
 * write-through to both tiers. An optional {@link CacheBus} broadcasts
 * invalidations so peer instances drop their (now stale) L1 copies — the L2 is
 * shared, so only L1 needs cross-instance invalidation.
 */

import { type Duration, resolveTtlSeconds } from "../duration.js";
import { E_ECHO_NOT_TAGGABLE, E_L2_CACHE_ERROR } from "../errors.js";
import type {
	CacheDriver,
	CacheEntry,
	DriverSetOptions,
	TaggableDriver,
} from "../types.js";

/** A cross-instance invalidation message. */
export interface BusMessage {
	type: "delete" | "clear";
	keys: string[];
	/**
	 * Which subtree a `clear` covers. Absent means the whole store.
	 *
	 * A namespaced clear that told its peers "drop everything" threw away
	 * every other tenant's L1 entries on those instances — the same mistake
	 * as flushing locally, one hop away. A message from an older instance
	 * carries none, and is acted on as the whole-store clear it meant.
	 */
	prefix?: string;
	/**
	 * The tier that published it.
	 *
	 * A pub/sub bus delivers to every subscriber INCLUDING the publisher —
	 * Redis does, and Redis pub/sub is what this is for. Without a sender to
	 * recognise, every `set` published a delete, received it back, and dropped
	 * the L1 copy it had just written: L1 held nothing after any write, and
	 * every read went to L2. Upstream draws the same line one layer down, where
	 * each bus transport stamps its own id and skips what it sent
	 * (`@boringnode/bus`, `transports/memory.js`: `if (busId === this.#id)
	 * continue`).
	 *
	 * Optional, and a message without one is acted on: a bus that predates this
	 * field keeps working, at worst doing the redundant local invalidation it
	 * already did.
	 */
	senderId?: string;
	/**
	 * The store that published it. Several stores — and several applications
	 * — can share one channel, and a message carried no store: one store's
	 * write dropped another store's L1 copy of the same key, and its
	 * deleteByTag flushed every other store's L1. A tier with a store name
	 * acts only on messages carrying the same one, as upstream drops messages
	 * for caches it does not manage.
	 */
	store?: string;
}

/**
 * Whether a received frame is an invalidation message, field by field.
 *
 * A bus hands over whatever arrived on the channel. Trusted as is, a string
 * `keys` was iterated character by character, any unknown `type` read as a
 * delete, and a missing `keys` threw inside the handler.
 */
export function isBusMessage(value: unknown): value is BusMessage {
	if (typeof value !== "object" || value === null) return false;
	const type = Reflect.get(value, "type");
	const keys = Reflect.get(value, "keys");
	const optional = (name: string): boolean => {
		const field = Reflect.get(value, name);
		return field === undefined || typeof field === "string";
	};
	return (
		(type === "delete" || type === "clear") &&
		Array.isArray(keys) &&
		keys.every((key) => typeof key === "string") &&
		optional("prefix") &&
		optional("senderId") &&
		optional("store")
	);
}

/** Duck-typed pub/sub bus for cross-instance L1 invalidation (e.g. Redis pub/sub). */
export interface CacheBus {
	publish(message: BusMessage): void | Promise<void>;
	/**
	 * Start listening for peer invalidations.
	 *
	 * AWAITED, and a rejection is an answer. A bus that reports its failure and
	 * resolves anyway — which is what a Redis client shared with the rest of
	 * the application does — left the tier believing it was subscribed while no
	 * handler was installed: every instance then served its own stale L1 until
	 * the TTL ran out, including for anything an application had cached about
	 * who may do what.
	 */
	subscribe(handler: (message: BusMessage) => void): void | Promise<void>;
	/**
	 * Stop listening — the HANDLER names which subscription, because a bus is
	 * shared: quasar keeps a `Set` per channel, so "drop everything here" would
	 * silence whatever else the application listens to on the connection the
	 * cache borrows.
	 *
	 * There was no way to stop at all, so every hot reload and every test left
	 * another handler on the bus: each holding an L1 nobody would read again,
	 * and each acting on invalidations meant for a driver that no longer
	 * exists. Optional, so a bus written against the old contract still works —
	 * it just leaks, and now that is the bus's omission rather than a gap in
	 * the contract.
	 */
	unsubscribe?(handler: (message: BusMessage) => void): void | Promise<void>;
}

export interface TieredDriverOptions {
	l1: CacheDriver;
	l2: CacheDriver;
	bus?: CacheBus;
	/**
	 * Treat a failed L2 read as a miss and a failed L2 write as skipped,
	 * rather than failing the call (upstream `suppressL2Errors`). Default
	 * `true`: there is an L1 to serve from, so a Redis outage costs hit rate,
	 * not every request. `false` surfaces each failure as an
	 * {@link E_L2_CACHE_ERROR}.
	 *
	 * Invalidations — `delete`, `flush`, `deleteByTag` — report a failed L2
	 * either way: a removal that did not reach the shared tier leaves the
	 * value served to every other instance, and the caller has to know.
	 */
	suppressL2Errors?: boolean;
	/**
	 * After an L2 failure, skip the L2 for this long instead of waiting on a
	 * dead server for every call (upstream `l2CircuitBreakerDuration`).
	 * Off by default.
	 */
	l2CircuitBreakerDuration?: Duration;
	/**
	 * The store this tier belongs to, stamped on what it publishes and
	 * required on what it acts on. Set by the store manager from the config
	 * key; a tier without one acts on every well-formed message.
	 */
	store?: string;
}

function isTaggable(driver: CacheDriver): driver is TaggableDriver {
	const candidate: Partial<TaggableDriver> = driver;
	return (
		typeof candidate.setWithTags === "function" &&
		(typeof candidate.deleteByTag === "function" ||
			typeof candidate.flushTags === "function")
	);
}

async function readEntry<T>(
	driver: CacheDriver,
	key: string,
): Promise<CacheEntry<T> | null> {
	if (driver.getEntry) return driver.getEntry<T>(key);
	const value = await driver.get<T>(key);
	return value === null ? null : { value, stale: false };
}

async function writeEntry(
	driver: CacheDriver,
	key: string,
	value: unknown,
	options: DriverSetOptions,
): Promise<void> {
	if (driver.setEntry) {
		await driver.setEntry(key, value, options);
		return;
	}
	if (options.tags && options.tags.length > 0 && isTaggable(driver)) {
		await driver.setWithTags(key, value, options.tags, options.ttlSeconds);
		return;
	}
	await driver.set(key, value, options.ttlSeconds);
}

/**
 * Run one tier's operation, capturing a rejection instead of letting it escape.
 *
 * The two tiers are attempted independently on purpose: awaiting L1 first meant
 * a local driver that threw — a Redis L1 whose socket just dropped, one
 * mid-shutdown — aborted the call before the SHARED tier was touched, so a
 * `delete` left the copy every other instance reads. Upstream reaches the same
 * end by never awaiting L1 at all (`this.l1?.set(...)` with no await, then
 * `await this.l2?.set(...)`). The failure is still reported, after both tiers
 * have had their turn.
 */
async function settle<T>(
	run: () => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
	try {
		return { ok: true, value: await run() };
	} catch (error) {
		return { ok: false, error };
	}
}

export class TieredDriver implements TaggableDriver {
	#l1: CacheDriver;
	#l2: CacheDriver;
	#bus: CacheBus | undefined;
	/** The listener on the bus, kept so `disconnect` can name it again. */
	#busHandler: ((message: BusMessage) => void) | undefined;
	/** This tier, as a bus sender. */
	readonly #id = crypto.randomUUID();

	readonly #store: string | undefined;
	readonly #suppressL2Errors: boolean;
	/** How long the breaker stays open after an L2 failure; `0` for no breaker. */
	readonly #breakerMs: number;
	/** Until when (epoch ms) the L2 is skipped. */
	#breakerUntil = 0;
	/** Whether the last L2 call failed — so an outage is reported once, not per call. */
	#l2Failing = false;
	/**
	 * Reads waiting on L2, by key, each with the number of invalidations of
	 * that key seen since the first of them began. A promotion compares it
	 * with what it saw before its L2 read: an L2 answer taken before a write
	 * or a delete is older than that change, and copying it into L1 brought the
	 * invalidated value back for as long as the copy lived (forever without a
	 * TTL). Only keys with a read in flight are tracked, so it stays bounded.
	 */
	readonly #reads = new Map<
		string,
		{ readers: number; invalidations: number }
	>();
	/** Invalidations of many keys at once (flush, clear, deleteByTag). */
	#bulkInvalidations = 0;

	constructor(options: TieredDriverOptions) {
		this.#l1 = options.l1;
		this.#l2 = options.l2;
		this.#bus = options.bus;
		this.#suppressL2Errors = options.suppressL2Errors ?? true;
		this.#breakerMs =
			Math.max(0, resolveTtlSeconds(options.l2CircuitBreakerDuration, 0)) *
			1000;
		this.#store = options.store;
		this.#onPeerMessage = (message: BusMessage): void => {
			// Checked here and not only in the transport: a custom bus hands
			// over whatever it received.
			if (!isBusMessage(message)) return;
			// Our own invalidation, come back round the bus. Acting on it would
			// undo the write that sent it.
			if (message.senderId === this.#id) return;
			if (this.#store !== undefined && message.store !== this.#store) return;
			// Peer invalidation: only the local L1 needs clearing (L2 is shared).
			if (message.type === "clear") {
				this.#bulkInvalidations++;
				void this.#invalidate("flush", () => this.#l1.flush(message.prefix));
				return;
			}
			for (const key of message.keys) {
				this.#invalidated(key);
				void this.#invalidate(key, () => this.#l1.delete(key));
			}
		};
	}

	/** The listener this tier will install, built once in the constructor. */
	readonly #onPeerMessage: (message: BusMessage) => void;
	/** A subscribe in flight, so two callers do not open two. */
	#connecting: Promise<void> | undefined;

	/**
	 * Subscribe to the bus. Idempotent, and awaited by whoever readies the app.
	 *
	 * NOT done in the constructor: a store is built when the cache service is
	 * published, which happens while the application boots — including under an
	 * inspection that never shuts anything down. Opening the socket there left
	 * a subscriber behind every time someone listed the routes.
	 */
	async connect(): Promise<void> {
		if (!this.#bus || this.#busHandler) return;
		// SINGLE-FLIGHT. Two callers — the provider readying and the first
		// operation on a store built after that — both saw an empty handler
		// before the first `await` resolved, so both subscribed and only one
		// came off. `#busHandler` is set after the await, which is exactly the
		// window; the promise closes it.
		const bus = this.#bus;
		this.#connecting ??= (async () => {
			await bus.subscribe(this.#onPeerMessage);
			// Recorded only once the bus has accepted it. Marked before, a
			// failed subscribe left a handler this driver believed was
			// installed and would later try to remove.
			this.#busHandler = this.#onPeerMessage;
		})();
		try {
			await this.#connecting;
		} finally {
			// Cleared either way: a failure must be retryable, and a success
			// has `#busHandler` to say so.
			this.#connecting = undefined;
		}
	}

	/**
	 * Apply one peer invalidation to L1, reporting rather than escaping.
	 *
	 * This runs inside a bus callback, so nobody awaits it: an L1 that rejects
	 * — a Redis L1 whose socket just dropped, a driver mid-shutdown — was an
	 * unhandled rejection, which on a default Node ends the process. A cache
	 * layer failing to forget a key must not do that.
	 *
	 * It is reported and not retried: the entry keeps its own TTL, so the worst
	 * case is one stale read window on this instance, and a retry loop against
	 * a driver that is already failing buys nothing.
	 */
	#invalidate(what: string, run: () => Promise<unknown>): Promise<void> {
		return (async () => {
			await run();
		})().catch((error: unknown) => {
			process.stderr.write(
				`[echo] tiered L1 invalidation of '${what}' failed; the local copy may be stale until it expires: ${
					error instanceof Error ? error.message : String(error)
				}\n`,
			);
		});
	}

	/**
	 * Run a read or write against L2, the way upstream's remote cache does:
	 * skipped while the breaker is open, and on failure either answered by
	 * `fallback` (suppressed) or raised as an {@link E_L2_CACHE_ERROR}.
	 */
	async #onL2<T>(
		operation: string,
		run: () => Promise<T>,
		fallback: T,
	): Promise<{ ok: true; value: T } | { ok: false; value: T }> {
		if (Date.now() < this.#breakerUntil) return { ok: false, value: fallback };
		try {
			const value = await run();
			this.#l2Failing = false;
			return { ok: true, value };
		} catch (error) {
			this.#l2Failed(operation, error);
			if (this.#suppressL2Errors) return { ok: false, value: fallback };
			throw new E_L2_CACHE_ERROR(error, { operation });
		}
	}

	/** Open the breaker, and report the outage when it starts. */
	#l2Failed(operation: string, error: unknown): void {
		if (this.#breakerMs > 0) this.#breakerUntil = Date.now() + this.#breakerMs;
		if (this.#l2Failing) return;
		this.#l2Failing = true;
		process.stderr.write(
			`[echo] tiered L2 ${operation} failed; serving from L1 until it answers again: ${
				error instanceof Error ? error.message : String(error)
			}\n`,
		);
	}

	/**
	 * Run an invalidation against L2. Never suppressed and never skipped by
	 * the breaker: a removal that did not reach the shared tier leaves the
	 * value there for every other instance. NAMED DEVIATION — upstream
	 * suppresses these too; reporting them is the safer side.
	 */
	async #invalidateL2<T>(
		operation: string,
		run: () => Promise<T>,
	): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
		try {
			const value = await run();
			this.#l2Failing = false;
			return { ok: true, value };
		} catch (error) {
			this.#l2Failed(operation, error);
			return { ok: false, error: new E_L2_CACHE_ERROR(error, { operation }) };
		}
	}

	/** Count an invalidation of `key` against the reads waiting on it. */
	#invalidated(key: string): void {
		const read = this.#reads.get(key);
		if (read) read.invalidations++;
	}

	async getEntry<T = unknown>(key: string): Promise<CacheEntry<T> | null> {
		const l1 = await readEntry<T>(this.#l1, key);
		if (l1 && !l1.stale) return l1;

		const read = this.#reads.get(key) ?? { readers: 0, invalidations: 0 };
		read.readers++;
		this.#reads.set(key, read);
		const seen = read.invalidations;
		const bulkSeen = this.#bulkInvalidations;
		const unchanged = (): boolean =>
			read.invalidations === seen && this.#bulkInvalidations === bulkSeen;
		try {
			return await this.#readL2<T>(key, l1, unchanged);
		} finally {
			read.readers--;
			if (read.readers === 0) this.#reads.delete(key);
		}
	}

	/**
	 * The L2 half of {@link getEntry}. `unchanged` says whether the key is
	 * still as it was when the L2 read began: once it is not, the answer is
	 * returned to this caller (its read did begin first) but never promoted.
	 */
	async #readL2<T>(
		key: string,
		l1: CacheEntry<T> | null,
		unchanged: () => boolean,
	): Promise<CacheEntry<T> | null> {
		// A failed L2 read is a miss: the stale L1 copy, if any, still serves.
		const { value: l2 } = await this.#onL2(
			"read",
			() => readEntry<T>(this.#l2, key),
			null,
		);
		if (l2 && !l2.stale) {
			if (!unchanged()) return l2;
			// Promote a fresh L2 hit into L1 — preserving the remaining logical TTL
			// so L1 cannot outlive L2 (a promotion with no TTL left an immortal L1
			// entry that kept serving a value the L2 had already expired).
			if (l2.expiresAt === undefined) {
				// Driver doesn't expose expiry — promoting with no TTL risks an
				// immortal L1 copy; skip promotion rather than cache it forever.
				return l2;
			}
			// With its tags: a copy promoted without them was invisible to
			// deleteByTag on this very instance, which skips its own bus
			// message — so a revoked entry kept being served from here.
			const opts: DriverSetOptions = l2.tags ? { tags: l2.tags } : {};
			if (l2.expiresAt > 0) {
				const remainingSeconds = (l2.expiresAt - Date.now()) / 1000;
				// Raced past expiry between the stale check and now — don't promote
				// a value that is already dead.
				if (remainingSeconds <= 0) return l2;
				opts.ttlSeconds = remainingSeconds;
			}
			// expiresAt === 0 → the L2 entry genuinely never expires → promote as-is.
			await writeEntry(this.#l1, key, l2.value, opts);
			// An invalidation that came in while an asynchronous L1 was still
			// taking the copy may have been applied before it: take it back out.
			if (!unchanged()) {
				await this.#invalidate(key, () => this.#l1.delete(key));
			}
			return l2;
		}
		if (l2) return l2; // stale L2 (grace)
		if (l1) return l1; // stale L1 (grace)
		return null;
	}

	async get<T = unknown>(key: string): Promise<T | null> {
		const entry = await this.getEntry<T>(key);
		if (entry === null || entry.stale) return null;
		return entry.value;
	}

	async set(key: string, value: unknown, ttlSeconds?: number): Promise<void> {
		await this.setEntry(key, value, { ttlSeconds });
	}

	async setEntry(
		key: string,
		value: unknown,
		options: DriverSetOptions,
	): Promise<void> {
		this.#invalidated(key);
		const l1 = await settle(() => writeEntry(this.#l1, key, value, options));
		const l2 = await settle(() =>
			this.#onL2(
				"write",
				async () => {
					await writeEntry(this.#l2, key, value, options);
					return true;
				},
				false,
			),
		);
		// Peers are told only when the shared write landed. Telling them to drop
		// their L1 for a value that never reached L2 sends every one of them to a
		// tier that does not have it. Upstream gates the same publish on the same
		// thing (`if (this.l2 && l2Success || !this.l2)`).
		if (l2.ok && l2.value.ok) {
			await this.#bus?.publish({
				type: "delete",
				keys: [key],
				senderId: this.#id,
				store: this.#store,
			});
		}
		if (!l1.ok) throw l1.error;
		if (!l2.ok) throw l2.error;
	}

	async delete(key: string): Promise<boolean> {
		this.#invalidated(key);
		const l1 = await settle(() => this.#l1.delete(key));
		const l2 = await this.#invalidateL2("delete", () => this.#l2.delete(key));
		if (l2.ok) {
			await this.#bus?.publish({
				type: "delete",
				keys: [key],
				senderId: this.#id,
				store: this.#store,
			});
		}
		if (!l1.ok) throw l1.error;
		if (!l2.ok) throw l2.error;
		return l1.value || l2.value;
	}

	async flush(prefix?: string): Promise<void> {
		this.#bulkInvalidations++;
		const l1 = await settle(() => this.#l1.flush(prefix));
		const l2 = await this.#invalidateL2("flush", () => this.#l2.flush(prefix));
		if (l2.ok) {
			// The prefix travels: a peer that flushed its WHOLE L1 on a
			// namespaced clear would throw away every other tenant's entries
			// on that instance, which is the same mistake one hop away.
			await this.#bus?.publish({
				type: "clear",
				keys: [],
				prefix,
				senderId: this.#id,
				store: this.#store,
			});
		}
		if (!l1.ok) throw l1.error;
		if (!l2.ok) throw l2.error;
	}

	async has(key: string): Promise<boolean> {
		return (await this.get(key)) !== null;
	}

	async setWithTags(
		key: string,
		value: unknown,
		tags: string[],
		ttlSeconds?: number,
	): Promise<void> {
		await this.setEntry(key, value, { ttlSeconds, tags });
	}

	async deleteByTag(tags: string[]): Promise<void> {
		const l1 = this.#l1;
		const l2 = this.#l2;
		if (!isTaggable(l1) || !isTaggable(l2)) {
			throw new E_ECHO_NOT_TAGGABLE([
				"TieredDriver.deleteByTag requires both tiers to be taggable",
			]);
		}
		this.#bulkInvalidations++;
		const local = await settle(() => l1.deleteByTag(tags));
		const shared = await this.#invalidateL2("deleteByTag", () =>
			l2.deleteByTag(tags),
		);
		// Peers can't map tags → keys locally; broadcast a clear so their L1 drops
		// any tagged copies (conservative but correct).
		if (shared.ok) {
			await this.#bus?.publish({
				type: "clear",
				keys: [],
				senderId: this.#id,
				store: this.#store,
			});
		}
		if (!local.ok) throw local.error;
		if (!shared.ok) throw shared.error;
	}

	/** @deprecated alias of {@link deleteByTag}. */
	async flushTags(tags: string[]): Promise<void> {
		return this.deleteByTag(tags);
	}
	/** Prune both layers (bentocache `prune`). */
	async prune(): Promise<void> {
		const l1 = await settle(async () => this.#l1.prune?.());
		const l2 = await settle(async () => this.#l2.prune?.());
		if (!l1.ok) throw l1.error;
		if (!l2.ok) throw l2.error;
	}

	/** Release the bus and both layers (bentocache `disconnect`). */
	async disconnect(): Promise<void> {
		// All three are released even when one refuses: a tier left connected
		// because its neighbour threw is a socket nobody closes, and a listener
		// left on the bus is an L1 nobody will read acting on invalidations for
		// a driver that no longer exists.
		// A subscribe still in flight finishes FIRST, so its listener is one this
		// teardown can see. Reading the handler ahead of it saw none, did
		// nothing, and the subscribe then installed a listener nothing was
		// tracking any more.
		if (this.#connecting) await this.#connecting.catch(() => {});
		// Forgotten only once the bus has accepted its removal. Cleared first, a
		// rejecting unsubscribe left a live listener nothing could name again —
		// not to retry it, not to remove it at a second shutdown.
		const handler = this.#busHandler;
		const bus = await settle(async () => {
			if (!handler) return;
			await this.#bus?.unsubscribe?.(handler);
			this.#busHandler = undefined;
		});
		const l1 = await settle(async () => this.#l1.disconnect?.());
		const l2 = await settle(async () => this.#l2.disconnect?.());
		if (!l1.ok) throw l1.error;
		if (!l2.ok) throw l2.error;
		if (!bus.ok) throw bus.error;
	}
}
