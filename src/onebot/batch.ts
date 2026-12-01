// Lightweight group-message debounce batcher (1-2s window) for rapid consecutive messages.

export interface OneBotBatcherOptions<T> {
	/** Quiet window (ms) when a batch contains a direct/urgent item. Default: 1200 ms. */
	directQuietMs?: number;
	/** Quiet window (ms) for ambient items. Default: 2000 ms. */
	ambientQuietMs?: number;
	/** Hard upper bound (ms) before forcing a flush during continuous chatter. Default: 10000 ms. */
	maxWaitMs?: number;
	isDirect?: (item: T) => boolean;
	onBatch: (items: T[]) => Promise<void>;
	onError?: (error: unknown, items: T[]) => void;
}

/** Prefer the latest directly addressed item in a batch so trailing ambient chat never suppresses it. */
export function selectBatchTrigger<T>(items: readonly T[], isDirect: (item: T) => boolean): T | undefined {
	for (let i = items.length - 1; i >= 0; i--) {
		if (isDirect(items[i]!)) return items[i];
	}
	return items.at(-1);
}

export class OneBotBatcher<T> {
	private readonly directQuietMs: number;
	private readonly ambientQuietMs: number;
	private readonly maxWaitMs: number;
	private readonly isDirect: (item: T) => boolean;
	private readonly onBatch: (items: T[]) => Promise<void>;
	private readonly onError?: (error: unknown, items: T[]) => void;
	private queue: T[] = [];
	private firstAt = 0;
	private lastAt = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private running: Promise<void> | null = null;
	private closing: "drain" | "discard" | null = null;

	constructor(options: OneBotBatcherOptions<T>) {
		this.directQuietMs = options.directQuietMs ?? 1200;
		this.ambientQuietMs = options.ambientQuietMs ?? 2000;
		this.maxWaitMs = options.maxWaitMs ?? 10_000;
		this.isDirect = options.isDirect ?? (() => false);
		this.onBatch = options.onBatch;
		this.onError = options.onError;
	}

	enqueue(item: T): void {
		if (this.closing) return;
		const now = Date.now();
		if (this.queue.length === 0) this.firstAt = now;
		this.queue.push(item);
		this.lastAt = now;
		this.arm();
	}

	get busy(): boolean {
		return this.queue.length > 0 || this.running !== null;
	}

	async stop(options: { drain?: boolean } = {}): Promise<void> {
		const drain = options.drain === true;
		this.closing = drain ? "drain" : "discard";
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
		if (drain && this.queue.length > 0) {
			this.flush(true);
		} else if (!drain) {
			this.queue = [];
		}
		if (this.running) await Promise.allSettled([this.running]);
	}

	private arm(): void {
		if (this.closing || this.queue.length === 0) return;
		if (this.timer) clearTimeout(this.timer);
		const quiet = this.queue.some(this.isDirect) ? this.directQuietMs : this.ambientQuietMs;
		const wait = Math.max(0, Math.min(this.lastAt + quiet, this.firstAt + this.maxWaitMs) - Date.now());
		this.timer = setTimeout(() => {
			this.timer = null;
			this.flush(false);
		}, wait);
		this.timer.unref();
	}

	private flush(drain: boolean): void {
		if (this.queue.length === 0) return;
		if (this.running && !drain) return;
		const batch = this.queue.splice(0);
		const previous = this.running ?? Promise.resolve();
		const work = previous
			.then(() => this.onBatch(batch))
			.catch((error) => {
				this.onError?.(error, batch);
			});
		this.running = work;
		void work.finally(() => {
			if (this.running !== work) return;
			this.running = null;
			if (this.queue.length > 0) this.arm();
		});
	}
}
