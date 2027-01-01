// Session-file store helpers: verify a file against pi's transcript, per-session
// lock, and the idle sweep. Nothing here knows about the caller.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One logical API message: consecutive same-role records are merged (Claude Code writes one record per block). */
export interface Logical { role: string; toolUseIds: string[]; toolResultIds: string[] }

function pushLogical(out: Logical[], role: string, content: unknown): void {
	let cur = out[out.length - 1];
	if (!cur || cur.role !== role) { cur = { role, toolUseIds: [], toolResultIds: [] }; out.push(cur); }
	if (!Array.isArray(content)) return;
	for (const b of content as any[]) {
		if (b?.type === "tool_use" && typeof b.id === "string") cur.toolUseIds.push(b.id);
		else if (b?.type === "tool_result" && typeof b.tool_use_id === "string") cur.toolResultIds.push(b.tool_use_id);
	}
}

export function logicalFromMessages(messages: Array<{ role: string; content: unknown }>, mapId: (id: string) => string = (x) => x): Logical[] {
	const out: Logical[] = [];
	for (const m of messages) pushLogical(out, m.role, m.content);
	for (const l of out) { l.toolUseIds = l.toolUseIds.map(mapId); l.toolResultIds = l.toolResultIds.map(mapId); }
	return out;
}

export function logicalFromFile(path: string): Logical[] {
	const out: Logical[] = [];
	// message.id of the assistant record that opened the trailing assistant turn (see the fold below).
	let asstId: string | undefined;
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line) continue;
		let rec: any;
		try { rec = JSON.parse(line); } catch { throw new Error("unparseable record"); }
		if ((rec?.type !== "user" && rec?.type !== "assistant") || rec.isSidechain || !rec.message?.role) continue;
		// Not conversation: meta user records, synthetic / API-error assistant records, and
		// assistant records with no text or tool_use (thinking-only or empty leftovers of an
		// aborted turn). The transcript side drops those too (convert.ts, aborted turns).
		if (rec.isMeta || rec.isApiErrorMessage || rec.message.model === "<synthetic>") continue;
		if (rec.type === "assistant" && !(Array.isArray(rec.message.content) && rec.message.content.some((b: any) => b?.type === "text" && b.text || b?.type === "tool_use"))) continue;
		// Claude Code writes one assistant record per content block of ONE API message (same message.id),
		// and the deny hook's tool_result lands between the blocks: a(t1) u(d1) a(t2) u(d2). That is one
		// logical turn a[t1,t2] u[d1,d2], as in the transcript. Fold a same-id assistant record back into
		// the turn it continues, but only across a user message that holds nothing but tool_results.
		if (rec.type === "assistant") {
			const id = typeof rec.message.id === "string" ? rec.message.id : undefined;
			const gap = out[out.length - 1], turn = out[out.length - 2];
			if (id && id === asstId && gap?.role === "user" && gap.toolResultIds.length && turn?.role === "assistant") {
				out.pop();
				pushLogical(out, "assistant", rec.message.content); // merges into `turn`
				out.push(gap); // later denials merge into it
				continue;
			}
			asstId = id;
		}
		pushLogical(out, rec.message.role, rec.message.content);
	}
	return out;
}

/**
 * Digest of the text of the first logical user message in pi's transcript (the leading run of
 * user messages), whitespace ignored. It is kept beside the session file and compared with the
 * next transcript's, never with the file: Claude Code may store a prompt in a form of its own,
 * and that must not read as a changed conversation.
 */
export function firstUserDigest(messages: Array<{ role: string; content?: unknown }>): string {
	const texts: string[] = [];
	for (const m of messages) {
		if (m.role === "system") continue;
		if (m.role !== "user") break;
		if (typeof m.content === "string") texts.push(m.content);
		else if (Array.isArray(m.content)) for (const b of m.content as any[]) if (b?.type === "text") texts.push(b.text);
	}
	return createHash("sha256").update(texts.join(" ").replace(/\s+/g, " ").trim()).digest("hex");
}

const firstFor = (path: string) => `${path}.first`;

/** Remember the digest the session file was last used with. */
export function saveFirstUser(path: string, digest: string): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(firstFor(path), digest);
}

/** False only when a digest is on file and differs (a file from an older version has none). */
function sameFirstUser(path: string, digest: string): boolean {
	try { return readFileSync(firstFor(path), "utf8") === digest; } catch { return true; }
}

/** True when the file holds more than one exchange. A missing or unreadable file holds none. */
export function holdsConversation(path: string): boolean {
	try { return logicalFromFile(path).length > 2; } catch { return false; }
}

const sameSet = (a: string[], b: string[]) => a.length === b.length && new Set(a).size === new Set(b).size && a.every((x) => b.includes(x));

/**
 * The verify rule. Returns undefined when the file matches, else the reason.
 *  0. the first user message is the one the file was last used with (see firstUserDigest): a
 *     compaction can replace only that message and leave the shape below unchanged;
 *  1. file has the same number of logical messages as the transcript (same roles in order);
 *  2. every logical message has the same tool_use ids and tool_result ids in both (non-conversation
 *     records in the file are skipped, see logicalFromFile);
 *  3. when the transcript ends in tool results: their ids equal those tool_use ids, and the
 *     file's trailing user message already holds a tool_result (denial) for each of them.
 */
export function verifyAgainst(path: string, expected: Logical[], resultIds: string[], firstUser: string): string | undefined {
	let file: Logical[];
	try { file = logicalFromFile(path); } catch (e: any) { return `file unreadable: ${e?.message ?? e}`; }
	if (file.length !== expected.length) return `message count ${file.length} != transcript ${expected.length}`;
	if (!sameFirstUser(path, firstUser)) return "first user message changed";
	for (let i = 0; i < file.length; i++) {
		if (file[i].role !== expected[i].role) return `role mismatch at message ${i}`;
		if (!sameSet(file[i].toolUseIds, expected[i].toolUseIds)) return `tool_use ids differ at message ${i}`;
		if (!sameSet(file[i].toolResultIds, expected[i].toolResultIds)) return `tool_result ids differ at message ${i}`;
	}
	const lastA = (l: Logical[]) => { for (let i = l.length - 1; i >= 0; i--) if (l[i].role === "assistant") return i; return -1; };
	const fi = lastA(file), ei = lastA(expected);
	if (fi !== ei) return "last assistant position differs";
	if (fi >= 0 && !sameSet(file[fi].toolUseIds, expected[ei].toolUseIds)) return `tool_use ids differ (file: ${file[fi].toolUseIds.join(",")}; transcript: ${expected[ei].toolUseIds.join(",")})`;
	if (resultIds.length) {
		if (fi < 0) return "results without an assistant message";
		if (!sameSet(resultIds, file[fi].toolUseIds)) return "transcript results do not match the file's last tool_use ids";
		const tail = file[fi + 1];
		if (!tail || tail.role !== "user" || !resultIds.every((id) => tail.toolResultIds.includes(id))) return "denial records missing after the last assistant message";
	}
	return undefined;
}

export const tempFor = (path: string) => `${path}.tmp`;

/** Remove a session file and anything beside it (temp file, per-session folder). */
export function removeSessionFiles(path: string): void {
	if (!path.endsWith(".jsonl")) return;
	rmSync(path, { force: true });
	rmSync(tempFor(path), { force: true });
	rmSync(firstFor(path), { force: true });
	rmSync(path.replace(/\.jsonl$/, ""), { recursive: true, force: true });
}

export interface LockHandle {
	/** Resolves when this holder owns the slot. */
	acquired: Promise<void>;
	/** Give the slot up: releases it now if held, or as soon as it is granted if still waiting. Idempotent. */
	cancel(): void;
}

/**
 * Per-session lock: a promise chain keyed by session id. IN-PROCESS ONLY: two processes
 * sharing one session folder are not protected from each other.
 */
export function createLocks() {
	const tails = new Map<string, Promise<void>>();
	return (key: string): LockHandle => {
		const prev = tails.get(key) ?? Promise.resolve();
		let done!: () => void;
		const mine = new Promise<void>((r) => { done = r; });
		const tail = prev.then(() => mine);
		tails.set(key, tail);
		let finished = false;
		const cancel = () => {
			if (finished) return;
			finished = true;
			done();
			// Clear the slot only when nobody queued behind us.
			void tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
		};
		return { acquired: prev, cancel };
	};
}

/** Delete session files (and stale temp files) untouched for `ttlMs`. Returns how many sessions went. */
export function sweepIdle(dir: string, ttlMs: number, now: number): number {
	if (!(ttlMs > 0) || !existsSync(dir)) return 0;
	let n = 0;
	for (const name of readdirSync(dir)) {
		if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl(\.tmp|\.first)?$/i.test(name)) continue;
		const p = join(dir, name);
		try {
			if (now - statSync(p).mtimeMs <= ttlMs) continue;
			if (!name.endsWith(".jsonl")) rmSync(p, { force: true });
			else { removeSessionFiles(p); n++; }
		} catch { /* raced with another delete */ }
	}
	return n;
}