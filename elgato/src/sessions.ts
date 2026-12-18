/**
 * Session store and tmux/iTerm2 plumbing shared by all Agent Sessions actions;
 * the macOS counterpart of com_rucker_AgentSessions/sessions.py.
 *
 * The hook (hooks/agent_deck_hook.py at the repo root) writes one JSON file
 * per agent session (Claude Code, Copilot or Grok) into STATE_DIR. Every
 * action redraws once a second, so reads are cached and shared through a
 * single SessionStore.
 */

import { execFile } from "node:child_process";
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

import streamDeck from "@elgato/streamdeck";

export const STATE_DIR = join(homedir(), ".cache", "agent-deck");
// Per-session stats from hooks/agent_deck_statusline.py, kept apart from the hook's files.
const STATS_DIR = join(homedir(), ".cache", "agent-deck-stats");

export const WORKING = "working";
export const IDLE = "idle";
export const DONE = "done";
export const PERMISSION = "permission";
export const UNKNOWN = "unknown"; // an agent seen in tmux, but no hook has reported yet
const ATTENTION = [PERMISSION, DONE];

const TERMINAL_BUNDLE_ID = "com.googlecode.iterm2";

const READ_CACHE_MS = 500;
// How much of a transcript's end to search for an interrupt.
const TRANSCRIPT_TAIL_BYTES = 64 * 1024;
const INTERRUPTED = "[Request interrupted by user";
// A dialog answered with what to do instead; Claude Code carries on with it.
const REJECTED_WITH_FEEDBACK = "The user doesn't want to proceed with this tool use. The tool use was rejected";
// Checks in a row without the approval dialog on screen before a pending permission counts as answered.
const ANSWERED_AFTER_MISSES = 2;
// Checks in a row with Claude's screen idle and unchanged before its turn counts as interrupted.
const INTERRUPTED_AFTER_CHECKS = 3;
const TMUX_INTERVAL_MS = 1000;
const PRUNE_INTERVAL_MS = 10_000;
// Sessions outside tmux can't be checked for liveness; drop them once they've
// been silent this long in case SessionEnd never fired (crash, kill -9).
const UNTRACKED_MAX_AGE_SECONDS = 12 * 3600;

const SHELLS = new Set(["bash", "zsh", "fish", "sh", "dash"]);

export const CLAUDE = "claude";

// Started and stopped by hooks/agent_deck_demo.py, at the repo root next to this plugin's bin/plugin.js.
export const DEMO_SESSION = "zz-demo";
const DEMO_SCRIPT = join(dirname(realpathSync(fileURLToPath(import.meta.url))), "..", "..", "..", "hooks", "agent_deck_demo.py");
const DEMO_TIMEOUT_MS = 60_000;

/** The agent running in a tmux pane, from #{pane_current_command}. */
function paneAgent(command: string): string | null {
	// Claude Code sets its process title to its version, e.g. "2.1.311".
	if (command === CLAUDE || /^\d+\.\d+\.\d+$/.test(command)) return CLAUDE;
	// Grok's binary is named per platform, e.g. "grok-macos-aarch64" (tmux cuts it short).
	if (command === "grok" || command.startsWith("grok-")) return "grok";
	return command === "copilot" ? command : null;
}

// Each agent's tool permission dialog with its one-time "Yes" highlighted; the
// captured digit answers it. Copilot's sits in a box, and its folder-trust
// question ("Do you trust the files…") must not match. Grok's "Yes" moves (3 for
// an edit, a fetch or an MCP tool, 2 for a shell command, where 3 is "No"), and
// its option 1 is always-approve mode, so only a highlighted one-time "Yes",
// "Yes, proceed" or "Yes, allow once" counts.
const APPROVE_DIALOGS: Record<string, RegExp> = {
	claude: /^\s*❯\s*(1)\.\s*Yes\s*$(?=[\s\S]*[Ee]sc to cancel)/m,
	copilot: /Do you want to [^\n]*\?[\s│]*❯ (1)\. Yes[ │]*$(?=[\s\S]*↑\/↓ to navigate · enter to select · esc to cancel)/m,
	grok: /^\s*┃\s+(\d) \(●\) Yes(?:, proceed|, allow once)?\s*$(?=[\s\S]*\d\/\d:select\s+│\s+Tab:next option)/m,
};

/**
 * What Grok's dialog asks, in the hook's style ("$ <command>", "Edit <file>",
 * "Fetch <host>", "<server>: <tool>"): its notification only says "Tool
 * permission requested".
 */
function grokRequest(screen: string): string | null {
	const heading = /^\s*┃\s+›\s+(.+?)\s*$/m.exec(screen)?.[1];
	if (!heading) return null;
	const fetch = /^Allow Fetch: (\S+)\?$/.exec(heading);
	if (fetch) return `Fetch ${URL.canParse(fetch[1]) ? new URL(fetch[1]).host : fetch[1]}`;
	const mcp = /^Allow \((.+?)\) (.+)\?$/.exec(heading);
	if (mcp) return `${mcp[1]}: ${mcp[2]}`;
	const edit = /^Allow (\S+) to (.+)\?$/.exec(heading);
	if (edit) return `${edit[1]} ${basename(edit[2])}`;
	// A shell command's heading describes it; the command follows.
	const command = /^\s*┃\s+│ (.+?)\s*$/m.exec(screen.slice(screen.indexOf(heading)));
	return command ? `$ ${command[1]}` : heading;
}

/** The key that answers the agent's approval dialog on this screen, or null if it isn't showing. */
function approveKey(agent: string | undefined, screen: string): string | null {
	return APPROVE_DIALOGS[agent ?? CLAUDE]?.exec(screen)?.[1] ?? null;
}

/**
 * Claude's input box is up, with no "esc to interrupt" below it. That alone
 * doesn't mean idle: typing while Claude works hides the hint too, but then its
 * timer or output keeps changing the screen.
 */
function showsIdlePrompt(screen: string): boolean {
	const footer = /^─{10,}\n❯[\s\S]*\n─{10,}$([\s\S]*)/m.exec(screen)?.[1];
	return footer !== undefined && !footer.includes("esc to interrupt");
}

/**
 * The heading of the dialog Copilot is showing, if it's one that waits for a
 * choice: a box at the bottom of the screen, with "↑/↓ to navigate · enter to select" in
 * it. Its plan review ("Plan Ready for Review") fires no hook at all.
 */
function copilotChoice(screen: string): string | null {
	const boxes = screen.split(/^╭─+╮$/m);
	const box = boxes.length > 1 ? boxes[boxes.length - 1] : "";
	if (!/\n╰─+╯\s*$/.test(box) || !box.includes("↑/↓ to navigate · enter to select")) return null;
	return /^│ (.+?)\s*│$/m.exec(box)?.[1] ?? null;
}

// The Stream Deck app starts plugins with a minimal PATH, which misses Homebrew,
// and no locale, under which tmux prints the tabs in our -F formats as "_".
const ENV = {
	...process.env,
	PATH: ["/opt/homebrew/bin", "/usr/local/bin", process.env.PATH ?? "/usr/bin:/bin"].join(":"),
	LANG: process.env.LANG || "en_US.UTF-8",
};

export type Session = {
	session_id: string;
	agent?: string; // claude (the default), copilot or grok
	cwd?: string;
	project?: string;
	tmux_pane?: string | null;
	started?: number;
	updated?: number;
	state?: string;
	since?: number;
	request?: string;
	request_kind?: string;
	transcript_path?: string; // Claude Code's transcript, where an interrupt shows up
	prompted?: number; // epoch seconds of the last prompt
	context_used_percentage?: number; // from STATS_DIR, when the agent's status line has reported it
	ai_credits?: number; // from STATS_DIR: Copilot's AI Credits used this session
};

type Result = { ok: boolean; stdout: string; stderr: string };

function run(command: string, args: string[], timeoutMs = 3000): Promise<Result> {
	return new Promise((resolve) => {
		execFile(command, args, { env: ENV, timeout: timeoutMs }, (error, stdout, stderr) => {
			resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
		});
	});
}

export function projectName(cwd: string | undefined): string {
	// Same naming as the hook's, so a placeholder keeps its label when replaced.
	if (!cwd) return "?";
	const path = normalize(cwd).replace(/\/+$/, "");
	if (path === normalize(homedir()).replace(/\/+$/, "")) return "~";
	return basename(path);
}

/** tmux position of a pane: session (numeric names first, naturally), window, pane. */
type PaneOrder = [number, number, string, number, number];

/**
 * What Claude Code's transcript says happened since its last hook, as
 * [state, since], or null. No hook fires when you interrupt it (Esc), or
 * when you answer a permission dialog by telling it what to do instead
 * (e.g. typing feedback on a plan), but both go into the transcript at once,
 * as a user entry: an interrupt leaves it waiting on you, feedback sets it
 * working again. Only the transcript's last user entry counts, and only if
 * it's newer than the prompt (interrupt) or the request (feedback).
 */
function transcriptState(session: Session): [string, number] | null {
	const path = session.transcript_path;
	const state = session.state;
	if ((session.agent ?? CLAUDE) !== CLAUDE || !path) return null;
	if (state !== WORKING && state !== PERMISSION) return null;
	let lines: string[];
	let size: number;
	try {
		const fd = openSync(path, "r");
		try {
			size = fstatSync(fd).size;
			const buffer = Buffer.alloc(Math.min(size, TRANSCRIPT_TAIL_BYTES));
			readSync(fd, buffer, 0, buffer.length, size - buffer.length);
			lines = buffer.toString("utf8").split("\n");
		} finally {
			closeSync(fd);
		}
	} catch {
		return null;
	}
	if (size > TRANSCRIPT_TAIL_BYTES) lines = lines.slice(1); // starts mid-entry
	for (const line of lines.reverse()) {
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.type !== "user" || entry.isSidechain) continue;
		const content = entry.message?.content;
		const blocks: Record<string, unknown>[] = Array.isArray(content)
			? content.filter((b) => b && typeof b === "object")
			: [];
		const at = Date.parse(String(entry.timestamp)) / 1000;
		if (Number.isNaN(at)) return null;
		if (blocks.some((b) => String(b.text ?? "").startsWith(INTERRUPTED))) {
			return at > (session.prompted ?? 0) ? [DONE, at] : null;
		}
		const feedback = blocks.some(
			(b) => b.type === "tool_result" && JSON.stringify(b.content ?? "").includes(REJECTED_WITH_FEEDBACK),
		);
		return state === PERMISSION && at > (session.since ?? 0) && feedback ? [WORKING, at] : null;
	}
	return null;
}

/** A session as of one hook update: what its screen showed since then is void after the next. */
function requestKey(session: Session): string {
	return `${session.session_id}@${session.updated}`;
}

type DialogCheck = { seen: boolean; misses: number; request?: string };

type IdleCheck = { screen: string; unchanged: number; interrupted: boolean };

function compareOrder(a: PaneOrder, b: PaneOrder): number {
	for (let i = 0; i < a.length; i++) {
		if (a[i] < b[i]) return -1;
		if (a[i] > b[i]) return 1;
	}
	return 0;
}

export class SessionStore {
	private sessionsCache: Session[] = [];
	private lastRead = 0;
	private suspects = new Set<string>();
	/** The tmux pane you're looking at: active pane AND iTerm2 frontmost. */
	focusedPane: string | null = null;
	/** pane_id -> its tmux position. */
	private paneOrder = new Map<string, PaneOrder>();
	/** pane_id -> agent and cwd for every tmux pane running an agent, hooked or not. */
	private agentPanes = new Map<string, { agent: string; path: string }>();
	private tmuxSessions = new Set<string>();
	/** requestKey -> whether its approval dialog has been on screen, checks since it last was, and what it asks. */
	private dialogChecks = new Map<string, DialogCheck>();
	/** requestKey -> whether Claude's turn was interrupted, judging by its screen. */
	private idleChecks = new Map<string, IdleCheck>();
	/** requestKey -> the heading of the Copilot dialog waiting on you. */
	private choices = new Map<string, string>();
	demoStarting = false;
	demoStopping = false;

	constructor() {
		this.loop(TMUX_INTERVAL_MS, () => this.trackTmux());
		this.loop(PRUNE_INTERVAL_MS, () => this.pruneOnce());
	}

	/** Runs `work` every `intervalMs`, never overlapping itself. */
	private loop(intervalMs: number, work: () => Promise<void>): void {
		const tick = async (): Promise<void> => {
			try {
				await work();
			} catch (e) {
				streamDeck.logger.warn(`[AgentSessions] background task failed: ${e}`);
			}
			setTimeout(tick, intervalMs);
		};
		setTimeout(tick, intervalMs);
	}

	// ------------------------------------------------------------------ //
	// Reading
	// ------------------------------------------------------------------ //

	/**
	 * All known sessions in tmux window order, so keys renumber the way tmux
	 * windows do. Sessions outside tmux (or not yet seen there) go last, by
	 * start time.
	 */
	sessions(): Session[] {
		if (Date.now() - this.lastRead > READ_CACHE_MS) {
			this.sessionsCache = this.readAll();
			this.lastRead = Date.now();
		}
		const all = [...this.sessionsCache.map((s) => this.withScreen(s)), ...this.unhookedSessions(this.sessionsCache)];
		return all.sort((a, b) => {
			const oa = a.tmux_pane ? this.paneOrder.get(a.tmux_pane) : undefined;
			const ob = b.tmux_pane ? this.paneOrder.get(b.tmux_pane) : undefined;
			if (oa && ob) return compareOrder(oa, ob);
			if (oa || ob) return oa ? -1 : 1;
			return (a.started ?? 0) - (b.started ?? 0) || a.session_id.localeCompare(b.session_id);
		});
	}

	/**
	 * Placeholders for agent panes with no state file yet, e.g. sessions
	 * started before the hooks were installed that haven't fired one since.
	 * Replaced by the real record as soon as that session triggers a hook.
	 */
	private unhookedSessions(hooked: Session[]): Session[] {
		const known = new Set(hooked.map((s) => s.tmux_pane));
		return [...this.agentPanes]
			.filter(([pane]) => !known.has(pane))
			.map(([pane, { agent, path }]) => ({
				session_id: `tmux:${pane}`,
				agent,
				tmux_pane: pane,
				project: projectName(path),
				state: UNKNOWN,
				started: 0,
			}));
	}

	/**
	 * No hook fires when a permission is granted, only when the tool finishes,
	 * which for a long command can be minutes. Once its dialog has left the
	 * screen, show the session as working until the hook catches up. Until then,
	 * the dialog may say more about the request than the hook could.
	 *
	 * Nor does Claude fire one when you interrupt it or deny a permission with
	 * Esc, so that's read from the screen too. Its transcript says so at once, and
	 * also when you answer a dialog with feedback.
	 *
	 * Copilot fires none when it asks you to review a plan.
	 */
	private withScreen(session: Session): Session {
		const found = transcriptState(session);
		if (found) {
			const { request: _request, request_kind: _kind, ...rest } = session;
			return { ...rest, state: found[0], since: found[1] };
		}
		if (this.idleChecks.get(requestKey(session))?.interrupted) {
			const { request: _request, request_kind: _kind, ...rest } = session;
			return { ...rest, state: DONE };
		}
		const choice = session.state === WORKING ? this.choices.get(requestKey(session)) : undefined;
		if (choice) return { ...session, state: PERMISSION, request: choice, request_kind: "other" };
		const check = session.state === PERMISSION ? this.dialogChecks.get(requestKey(session)) : undefined;
		if (!check) return session;
		if (check.misses < ANSWERED_AFTER_MISSES) {
			return check.request ? { ...session, request: check.request } : session;
		}
		const { request: _request, request_kind: _kind, ...rest } = session;
		return { ...rest, state: WORKING };
	}

	private readAll(): Session[] {
		let names: string[];
		try {
			names = readdirSync(STATE_DIR);
		} catch {
			return [];
		}
		const records: Session[] = [];
		for (const name of names) {
			if (!name.endsWith(".json") || name.startsWith(".")) continue;
			try {
				records.push(JSON.parse(readFileSync(join(STATE_DIR, name), "utf8")));
			} catch {
				// mid-write or removed; picked up next tick
			}
		}
		for (const record of records) {
			try {
				const stats = JSON.parse(readFileSync(join(STATS_DIR, `${record.session_id}.json`), "utf8"));
				if (typeof stats.context_used_percentage === "number") {
					record.context_used_percentage = stats.context_used_percentage;
				}
				if (typeof stats.ai_credits === "number") {
					record.ai_credits = stats.ai_credits;
				}
			} catch {
				// no stats yet
			}
		}
		return records;
	}

	isWatched(session: Session): boolean {
		return !!session.tmux_pane && session.tmux_pane === this.focusedPane;
	}

	/** Waiting on you, and you're not already looking at it. */
	needsAttention(session: Session): boolean {
		return ATTENTION.includes(session.state ?? "") && !this.isWatched(session);
	}

	/** Longest-waiting permission prompt first, then longest-waiting finished turn. */
	nextNeedingAttention(): Session | null {
		for (const state of ATTENTION) {
			const waiting = this.sessions().filter((s) => s.state === state && this.needsAttention(s));
			if (waiting.length) {
				return waiting.reduce((a, b) => ((b.since ?? 0) < (a.since ?? 0) ? b : a));
			}
		}
		return null;
	}

	invalidate(): void {
		this.lastRead = 0;
	}

	// ------------------------------------------------------------------ //
	// Tracking tmux layout and which pane you're looking at
	// ------------------------------------------------------------------ //

	private async trackTmux(): Promise<void> {
		await this.readTmuxPanes();
		const sessions = this.sessionsCache;
		const screens = await this.captureScreens(sessions);
		this.checkDialogs(sessions, screens);
		this.checkInterrupted(sessions, screens);
		this.checkChoices(sessions, screens);
		try {
			this.focusedPane = await this.readFocusedPane();
		} catch {
			this.focusedPane = null;
		}
	}

	private async readTmuxPanes(): Promise<void> {
		const result = await run("tmux", [
			"list-panes", "-a", "-F",
			["#{pane_id}", "#{session_name}", "#{window_index}", "#{pane_index}",
				"#{pane_current_command}", "#{pane_current_path}"].join("\t"),
		]);
		if (!result.ok) {
			this.paneOrder = new Map();
			this.agentPanes = new Map();
			this.tmuxSessions = new Set();
			return;
		}
		const order = new Map<string, PaneOrder>();
		const agents = new Map<string, { agent: string; path: string }>();
		const sessions = new Set<string>();
		for (const line of result.stdout.split("\n")) {
			const [paneId, session, window, pane, command, ...path] = line.split("\t");
			if (command === undefined) continue;
			sessions.add(session);
			// Session "10" sorts after "2", like tmux's own ordering.
			const numeric = /^\d+$/.test(session);
			order.set(paneId, [numeric ? 0 : 1, numeric ? Number(session) : 0, numeric ? "" : session,
				Number(window), Number(pane)]);
			const agent = paneAgent(command);
			if (agent) agents.set(paneId, { agent, path: path.join("\t") });
		}
		this.paneOrder = order;
		this.agentPanes = agents;
		this.tmuxSessions = sessions;
	}

	/** What's on screen in each busy session's pane, once per tick for all the checks below; null if unreadable. */
	private async captureScreens(sessions: Session[]): Promise<Map<string, string | null>> {
		const screens = new Map<string, string | null>();
		for (const { state, tmux_pane: pane } of sessions) {
			if ((state !== WORKING && state !== PERMISSION) || !pane || screens.has(pane)) continue;
			const result = await run("tmux", ["capture-pane", "-p", "-t", pane]);
			screens.set(pane, result.ok ? result.stdout : null);
		}
		return screens;
	}

	private checkDialogs(sessions: Session[], screens: Map<string, string | null>): void {
		const checks = new Map<string, DialogCheck>();
		for (const session of sessions) {
			if (session.state !== PERMISSION || !session.tmux_pane || !APPROVE_DIALOGS[session.agent ?? CLAUDE]) continue;
			const key = requestKey(session);
			const check = this.dialogChecks.get(key) ?? { seen: false, misses: 0 };
			const screen = screens.get(session.tmux_pane) ?? null;
			if (screen !== null && approveKey(session.agent, screen)) {
				check.seen = true;
				check.misses = 0;
			} else if (screen !== null && check.seen) {
				// Only a dialog seen on screen can disappear: one the pattern never
				// matches must not hide a pending request.
				check.misses++;
			}
			if (screen !== null && session.agent === "grok") {
				check.request = grokRequest(screen) ?? check.request;
			}
			checks.set(key, check);
		}
		this.dialogChecks = checks;
	}

	private checkInterrupted(sessions: Session[], screens: Map<string, string | null>): void {
		const checks = new Map<string, IdleCheck>();
		for (const session of sessions) {
			if (session.state !== WORKING && session.state !== PERMISSION) continue;
			if (!session.tmux_pane || (session.agent ?? CLAUDE) !== CLAUDE) continue;
			const key = requestKey(session);
			const last = this.idleChecks.get(key);
			const screen = screens.get(session.tmux_pane) ?? null;
			if (screen === null) {
				if (last) checks.set(key, last);
				continue;
			}
			const idle = showsIdlePrompt(screen);
			const unchanged = idle && screen === last?.screen ? last.unchanged + 1 : 0;
			// Once interrupted, typing a new prompt changes the screen but not that.
			const interrupted = idle && (last?.interrupted || unchanged >= INTERRUPTED_AFTER_CHECKS);
			checks.set(key, { screen, unchanged, interrupted });
		}
		this.idleChecks = checks;
	}

	private checkChoices(sessions: Session[], screens: Map<string, string | null>): void {
		const choices = new Map<string, string>();
		for (const session of sessions) {
			if (session.state !== WORKING || !session.tmux_pane || session.agent !== "copilot") continue;
			const screen = screens.get(session.tmux_pane);
			const choice = screen ? copilotChoice(screen) : null;
			if (choice) choices.set(requestKey(session), choice);
		}
		this.choices = choices;
	}

	private async readFocusedPane(): Promise<string | null> {
		if (!(await this.terminalIsFrontmost())) return null;
		// Run outside tmux, display-message reports the most recently used client.
		const result = await run("tmux", ["display-message", "-p", "#{pane_id}"]);
		return result.ok ? result.stdout.trim() || null : null;
	}

	/** lsappinfo needs no Automation/Accessibility permission, unlike osascript. */
	private async terminalIsFrontmost(): Promise<boolean> {
		const front = await run("lsappinfo", ["front"]);
		if (!front.ok || !front.stdout.trim()) return false;
		const info = await run("lsappinfo", ["info", "-only", "bundleid", front.stdout.trim()]);
		return info.ok && info.stdout.includes(`"${TERMINAL_BUNDLE_ID}"`);
	}

	// ------------------------------------------------------------------ //
	// Pruning sessions whose agent process is gone
	// ------------------------------------------------------------------ //

	private async pruneOnce(): Promise<void> {
		const result = await run("tmux", ["list-panes", "-a", "-F", "#{pane_id} #{pane_current_command}"]);
		const panes = new Map<string, string>();
		if (result.ok) {
			for (const line of result.stdout.split("\n")) {
				const space = line.indexOf(" ");
				if (space > 0) panes.set(line.slice(0, space), line.slice(space + 1));
			}
		}

		const now = Date.now() / 1000;
		const suspects = new Set<string>();
		for (const session of this.readAll()) {
			const pane = session.tmux_pane;
			const dead = pane && result.ok
				// Pane closed, or the agent exited back to the shell without SessionEnd.
				? !panes.has(pane) || SHELLS.has(panes.get(pane) ?? "")
				: now - (session.updated ?? now) > UNTRACKED_MAX_AGE_SECONDS;
			if (!dead) continue;
			// Require two consecutive dead sightings so a momentary blip
			// (e.g. a foreground shell command) doesn't drop a live session.
			if (this.suspects.has(session.session_id)) {
				this.remove(session);
			} else {
				suspects.add(session.session_id);
			}
		}
		this.suspects = suspects;
	}

	private remove(session: Session): void {
		for (const dir of [STATE_DIR, STATS_DIR]) {
			try {
				unlinkSync(join(dir, `${session.session_id}.json`));
			} catch {
				// already gone
			}
		}
		this.invalidate();
	}

	// ------------------------------------------------------------------ //
	// Jumping to a session
	// ------------------------------------------------------------------ //

	/** Any tmux target: a pane, or a whole session ("name:"). False if iTerm2 couldn't be raised. */
	async jumpTo(pane: string | null | undefined): Promise<boolean> {
		if (pane) {
			// switch-client handles panes in another tmux session; the other two
			// make the pane current within its window/session.
			const result = await run("tmux", [
				"switch-client", "-t", pane, ";",
				"select-window", "-t", pane, ";",
				"select-pane", "-t", pane,
			]);
			if (!result.ok) {
				streamDeck.logger.warn(`[AgentSessions] tmux jump to ${pane} failed: ${result.stderr.trim()}`);
			}
		}
		const raised = await run("open", ["-b", TERMINAL_BUNDLE_ID]);
		if (!raised.ok) {
			streamDeck.logger.warn(`[AgentSessions] could not raise iTerm2: ${raised.stderr.trim()}`);
		}
		return raised.ok;
	}

	// ------------------------------------------------------------------ //
	// Approving a permission prompt
	// ------------------------------------------------------------------ //

	static canApprove(session: Session | null): session is Session {
		return !!session && session.state === PERMISSION && session.request_kind === "tool" && !!session.tmux_pane;
	}

	/** Answers "Yes" once (never "don't ask again" or always-approve). */
	async approve(session: Session): Promise<boolean> {
		if (!SessionStore.canApprove(session)) return false;
		const pane = session.tmux_pane!;
		// Check the dialog is really on screen: it may have been answered in the
		// terminal already, and a stray digit would land in the prompt instead.
		const screen = await run("tmux", ["capture-pane", "-p", "-t", pane]);
		const key = screen.ok ? approveKey(session.agent, screen.stdout) : null;
		if (!key) {
			streamDeck.logger.info(`[AgentSessions] no approval dialog visible in ${pane}; not sending`);
			return false;
		}
		return (await run("tmux", ["send-keys", "-t", pane, key])).ok;
	}

	// ------------------------------------------------------------------ //
	// Demo Mode
	// ------------------------------------------------------------------ //

	demoRunning(): boolean {
		return this.tmuxSessions.has(DEMO_SESSION);
	}

	async runDemo(command: "start" | "stop"): Promise<boolean> {
		const result = await run("python3", ["-I", DEMO_SCRIPT, command], DEMO_TIMEOUT_MS);
		if (!result.ok) {
			streamDeck.logger.warn(`[AgentSessions] demo ${command} failed: ${result.stderr.trim()}`);
		}
		// So the key doesn't show the old state until the next tmux poll.
		await this.readTmuxPanes();
		this.invalidate();
		return result.ok;
	}
}

export const store = new SessionStore();
