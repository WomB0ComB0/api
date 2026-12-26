/**
 * TLA-ts formal model of `services/core/src/plugins/rateLimit.ts`
 * (`createRateLimitPlugin` + `LocalSlidingWindowStore` + circuit breaker).
 *
 * Models discrete time windows `{0, 1}` with `LIMIT = 2`, two concurrent requests (`r1`, `r2`)
 * calling `distributedStore.consume` with pre-`await` `nowMs`, falling back to
 * `LocalSlidingWindowStore` on timeout/error, plus circuit breaker `circuitOpenUntil`.
 */

type ReqId = "r1" | "r2";
type ReqPhase = "idle" | "awaiting_redis";

const LIMIT = 2;

let clock: 0 | 1 = 0;
let reqPhase: Record<ReqId, ReqPhase> = { r1: "idle", r2: "idle" };
let reqStartedWindow: Record<ReqId, 0 | 1> = { r1: 0, r2: 0 };

// `LocalSlidingWindowStore` bucket for one key
let bucketExists = false;
let bucketWindowStart: 0 | 1 = 0;
let bucketPrevCount = 0;
let bucketCurrCount = 0;

// Circuit breaker state
let consecutiveFailures = 0;
let circuitOpenUntil: 0 | 1 | 2 = 0; // 0 = closed, 1 = open through win 0, 2 = open through win 1
let maxCircuitOpenUntil: 0 | 1 | 2 = 0;

// Ghost counters
let allowedInWin1 = 0;
let maxBucketWindow: 0 | 1 = 0;

function localConsume(callWindow: 0 | 1): boolean {
	let targetWindow: 0 | 1 = callWindow;
	let prev = 0;
	let curr = 0;
	// Fixed `LocalSlidingWindowStore.consume`: never regress backwards in time
	if (bucketExists && callWindow <= bucketWindowStart) {
		targetWindow = bucketWindowStart;
		prev = bucketPrevCount;
		curr = bucketCurrCount;
	} else if (bucketExists && bucketWindowStart === callWindow - 1) {
		prev = bucketCurrCount;
		curr = 0;
	}

	if (curr + 1 > LIMIT) {
		bucketExists = true;
		bucketWindowStart = targetWindow;
		if (targetWindow > maxBucketWindow) maxBucketWindow = targetWindow;
		bucketPrevCount = prev;
		bucketCurrCount = curr;
		return false;
	}

	bucketExists = true;
	bucketWindowStart = targetWindow;
	if (targetWindow > maxBucketWindow) maxBucketWindow = targetWindow;
	bucketPrevCount = prev;
	bucketCurrCount = curr + 1;
	return true;
}

export const tickToWindow1 = () => {
	if (clock === 1) return;
	clock = 1;
};

export const startRedisConsume = (r: ReqId) => {
	if (reqPhase[r] !== "idle") return;
	if (clock < circuitOpenUntil) return;
	reqPhase[r] = "awaiting_redis";
	reqStartedWindow[r] = clock;
};

export const redisFailsAndFallsBack = (r: ReqId) => {
	if (reqPhase[r] !== "awaiting_redis") return;
	// Fixed `consumeBucket`: captures fresh `fallbackNow = nowFn()` (`clock`) after catch
	const fallbackNow = clock;
	if (consecutiveFailures < 3) consecutiveFailures += 1;
	if (consecutiveFailures >= 2) {
		const candidate: 0 | 1 | 2 = fallbackNow === 0 ? 1 : 2;
		circuitOpenUntil = candidate > circuitOpenUntil ? candidate : circuitOpenUntil;
		if (circuitOpenUntil > maxCircuitOpenUntil) maxCircuitOpenUntil = circuitOpenUntil;
	}
	const ok = localConsume(fallbackNow);
	if (ok && clock === 1) {
		allowedInWin1 += 1;
	}
	reqPhase[r] = "idle";
};

export const circuitOpenLocalFallback = () => {
	const ok = localConsume(clock);
	if (ok && clock === 1) {
		allowedInWin1 += 1;
	}
};

// --- Safety Invariants ---

export const bucketWindowNeverRegresses = (): boolean =>
	!bucketExists || bucketWindowStart >= maxBucketWindow;

export const window1LimitNotExceeded = (): boolean => allowedInWin1 <= LIMIT;

export const circuitCooldownNeverRegresses = (): boolean =>
	circuitOpenUntil >= maxCircuitOpenUntil;
