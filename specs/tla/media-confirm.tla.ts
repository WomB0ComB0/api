/**
 * TLA-ts formal model of the fixed `services/media/internal/application/media/presign.go`
 * (`ConfirmUploadUseCase.Execute`) + `postgres/asset_repository.go` (`ON CONFLICT (r2_key) DO NOTHING`).
 *
 * Models two concurrent confirm requests (`r1`, `r2`) running even on SEPARATE replicas
 * (so we deliberately do NOT assume the in-process `sync.Map` hides cross-replica races!)
 * alongside a client reusing the presigned PUT URL to upload `"p2"` to `stagingKey`.
 *
 * All 3 safety invariants are IDENTICAL to the pre-fix model:
 *   1. `atMostOneConfirmSucceeds`
 *   2. `committedAssetNeverOverwritten`
 *   3. `committedAssetNeverDeleted`
 */

type ReqId = "r1" | "r2";
type Payload = "none" | "p1" | "p2";
type ReqPhase =
	| "idle"
	| "checked_final"
	| "read_staging"
	| "claimed_db"
	| "done_ok"
	| "done_err";

// R2 storage state
let r2Staging: Payload = "p1";
let r2Final: Payload = "none";

// Postgres `media.assets` row for `finalKey` (UNIQUE on `r2_key`, `ON CONFLICT DO NOTHING`)
let dbPayload: Payload = "none";
let dbOwner: "none" | ReqId = "none";

// Ghost state: first committed payload & total successful confirms
let committedPayload: Payload = "none";
let successCount = 0;

// Per-request state
let phase: Record<ReqId, ReqPhase> = { r1: "idle", r2: "idle" };
let seenETag: Record<ReqId, Payload> = { r1: "none", r2: "none" };

// Client reuses presigned PUT URL to upload a different verified payload `"p2"` to `stagingKey`
export const clientPutStagingP2 = () => {
	if (r2Staging === "p2") return;
	r2Staging = "p2";
};

// Step 1: `HeadObject(finalKey)` check
export const stepCheckFinalAbsent = (r: ReqId) => {
	if (phase[r] !== "idle") return;
	if (r2Final !== "none") {
		r2Staging = "none";
		phase[r] = "done_err";
		return;
	}
	phase[r] = "checked_final";
};

// Step 2: `HeadObject(stagingKey)` + `ReadObjectHead(IfMatch: ETag)` + validate
export const stepReadAndValidateStaging = (r: ReqId) => {
	if (phase[r] !== "checked_final") return;
	if (r2Staging === "none") {
		phase[r] = "done_err";
		return;
	}
	seenETag[r] = r2Staging;
	phase[r] = "read_staging";
};

// Step 3 (FIXED): Atomically claim `finalKey` in Postgres (`ON CONFLICT (r2_key) DO NOTHING`) BEFORE CopyObject
export const stepClaimDb = (r: ReqId) => {
	if (phase[r] !== "read_staging") return;
	if (dbPayload !== "none") {
		// Conflict: another replica already claimed `finalKey`! Leave staging alone (winner deletes it) and never touch `r2Final`.
		phase[r] = "done_err";
		return;
	}
	dbPayload = seenETag[r];
	dbOwner = r;
	phase[r] = "claimed_db";
};

// Step 4 (FIXED): `CopyObject(stagingKey -> finalKey, CopySourceIfMatch: seenETag)`
export const stepCopyToFinal = (r: ReqId) => {
	if (phase[r] !== "claimed_db") return;
	if (r2Staging === "none" || r2Staging !== seenETag[r]) {
		// ETag changed before promotion: roll back ONLY our own uncommitted DB row; `r2Final` untouched!
		if (dbOwner === r) {
			dbPayload = "none";
			dbOwner = "none";
		}
		phase[r] = "done_err";
		return;
	}
	r2Final = seenETag[r];
	r2Staging = "none";
	committedPayload = seenETag[r];
	successCount += 1;
	phase[r] = "done_ok";
};

// --- Safety Invariants (IDENTICAL to pre-fix model!) ---

export const atMostOneConfirmSucceeds = (): boolean => successCount <= 1;

export const committedAssetNeverOverwritten = (): boolean =>
	committedPayload === "none" ||
	(r2Final === committedPayload && dbPayload === committedPayload);

export const committedAssetNeverDeleted = (): boolean =>
	committedPayload === "none" || (dbPayload !== "none" && r2Final !== "none");
