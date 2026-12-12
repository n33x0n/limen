import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";

// Only the view terminal decides color support. The launcher passes no color overrides.
const color = Boolean(process.stdout.isTTY && process.env.TERM !== "dumb" && process.env.NO_COLOR === undefined);
const reset = "\x1b[0m";
const path = /(?:\.{0,2}\/|~\/|\b[\w.-]+\/)[^\s"'`<>]+|\b[\w.-]+\.(?:ts|js|json|md|sh|py|rs)\b/;
const tokens = new RegExp(
	[
		// biome-ignore lint/suspicious/noControlCharactersInRegex: Preserve ANSI already present in engine output.
		/\x1b\[[0-?]*[ -/]*[@-~]/,
		/"(?:\\.|[^"\\])*"|'[^']*'|`[^`]*`/,
		path,
		/--?[\w][\w-]*/,
		/\b(?:const|let|var|function|return|import|from|export|async|await|if|else|throw|new|true|false|null)\b/,
		/\b(?:error|failed|failure|warning|warn|success|done|passed|think|wait|bash|read|write|edit|grep|glob|tool|result)\b/,
		/\[limen[^\]\n]*\]/,
		/(?:^\s*\$\s*|\b(?:node|git|npm|npx|cd|ls|cat|echo|printf|tail|rg|sed|curl)\b)/,
		/\b\d+\b/,
	]
		.map((pattern) => pattern.source)
		.join("|"),
	"gi",
);

function tokenCode(token: string): number {
	if (/^["'`]/.test(token)) {
		return 32;
	}
	if (path.test(token)) {
		return 36;
	}
	if (/^-/.test(token)) {
		return 33;
	}
	if (/^(?:error|failed|failure)$/i.test(token)) {
		return 31;
	}
	if (/^(?:warn|warning)$/i.test(token)) {
		return 33;
	}
	if (/^(?:success|done|passed)$/i.test(token)) {
		return 32;
	}
	if (/^\[limen|^(?:think|wait|result)$/i.test(token)) {
		return 35;
	}
	return 34;
}

class Syntax extends Transform {
	private readonly decoder = new StringDecoder("utf8");
	private pending = "";
	private fence = false;
	private diff = false;
	private timer: NodeJS.Timeout | undefined;

	private paint(text: string): string {
		if (/^\s*```/.test(text)) {
			this.fence = !this.fence;
			this.diff = this.fence && /^\s*```(?:diff|patch)\b/.test(text);
		} else if (!this.fence) {
			if (/^(?:diff --git |--- |\+\+\+ |@@ )/.test(text)) {
				this.diff = true;
			} else if (!text.trim()) {
				this.diff = false;
			}
		}
		const base = this.diff
			? /^(?:\+\+\+|---|@@)/.test(text)
				? 36
				: /^\+/.test(text)
					? 32
					: /^-/.test(text)
						? 31
						: 0
			: this.fence
				? 37
				: 0;
		const marker = this.diff && /^[+-](?![+-])/.test(text) ? text.charAt(0) : "";
		const painted = text.slice(marker.length).replace(tokens, (token) => {
			if (token.startsWith("\x1b")) {
				return token;
			}
			return `\x1b[${tokenCode(token)}m${token}\x1b[${base}m`;
		});
		return `\x1b[${base}m${marker}${painted}${reset}`;
	}

	private drain(final = false): void {
		clearTimeout(this.timer);
		let end = this.pending.indexOf("\n");
		while (end >= 0) {
			this.push(this.paint(this.pending.slice(0, end + 1)));
			this.pending = this.pending.slice(end + 1);
			end = this.pending.indexOf("\n");
		}
		if (this.pending && (final || this.pending.length >= 8192)) {
			this.push(this.paint(this.pending));
			this.pending = "";
		}
		if (this.pending) {
			this.timer = setTimeout(() => this.drain(true), 20);
		}
	}

	override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error) => void): void {
		this.pending += this.decoder.write(chunk);
		this.drain();
		callback();
	}

	override _flush(callback: (error?: Error) => void): void {
		this.pending += this.decoder.end();
		this.drain(true);
		callback();
	}

	override _destroy(error: Error | null, callback: (error: Error | null) => void): void {
		clearTimeout(this.timer);
		callback(error);
	}
}

const child = spawn("tail", ["-n", process.argv[2] === "watch" ? "200" : "+1", "-F", "--", process.argv[3] as string], {
	stdio: ["ignore", "pipe", "inherit"],
});
const output = color ? child.stdout.pipe(new Syntax()) : child.stdout;
output.pipe(process.stdout);
for (const signal of ["SIGTERM", "SIGHUP", "SIGINT"] as const) {
	process.on(signal, () => child.kill(signal));
}
process.stdout.on("error", () => child.kill("SIGTERM"));
child.once("error", (error) => {
	console.error(error.message);
	process.exitCode = 1;
});
child.once("close", (code, signal) => {
	process.exitCode = code ?? (signal ? 128 + (signal === "SIGINT" ? 2 : signal === "SIGHUP" ? 1 : 15) : 1);
});
