import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	SHELL_COMMAND_ENV_VAR,
	defineTool,
	formatSize,
	getShellConfig,
	resizeImage,
	truncateTail,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

const MAX_OUTPUT_BYTES = 50 * 1024 * 1024;
const MAX_STDERR_BYTES = 1024 * 1024;
// Used when the model declares no inline image limits.
const FALLBACK_RESIZE = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024, jpegQuality: 80 };

function imageMime(buffer: Buffer): string | undefined {
	if (buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString("ascii", 1, 4) === "PNG") return "image/png";
	if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "image/jpeg";
	if (buffer.length >= 6) {
		const head = buffer.toString("ascii", 0, 6);
		if (head === "GIF87a" || head === "GIF89a") return "image/gif";
	}
	if (
		buffer.length >= 12 &&
		buffer.toString("ascii", 0, 4) === "RIFF" &&
		buffer.toString("ascii", 8, 12) === "WEBP"
	) {
		return "image/webp";
	}
	if (buffer.length >= 2 && buffer.toString("ascii", 0, 2) === "BM") return "image/bmp";
	return undefined;
}

function killTree(child: ChildProcess): void {
	if (!child.pid) return;
	if (process.platform === "win32") {
		spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
	} else {
		child.kill("SIGKILL");
	}
}

interface RunResult {
	stdout: Buffer;
	stderr: Buffer;
	exitCode: number | null;
	timedOut: boolean;
	aborted: boolean;
	overflow: boolean;
}

function emptyResult(stderr: string): RunResult {
	return {
		stdout: Buffer.alloc(0),
		stderr: Buffer.from(stderr),
		exitCode: null,
		timedOut: false,
		aborted: false,
		overflow: false,
	};
}

async function run(
	command: string,
	timeoutSeconds: number | undefined,
	signal: AbortSignal | undefined,
	cwd: string,
): Promise<RunResult> {
	let shell: ReturnType<typeof getShellConfig>;
	try {
		shell = getShellConfig();
	} catch (error) {
		return emptyResult(error instanceof Error ? error.message : String(error));
	}

	// getShellConfig omits commandTransport for plain bash; upstream treats that as argv.
	const transport = shell.commandTransport ?? "argv";
	const env = { ...process.env };
	const args = [...shell.args];
	if (transport === "env") {
		env[SHELL_COMMAND_ENV_VAR] = command;
	} else if (transport === "argv") {
		args.push(command);
	}

	return await new Promise<RunResult>((resolve) => {
		let child: ChildProcess;
		try {
			child = spawn(shell.shell, args, {
				cwd,
				env,
				stdio: [transport === "stdin" ? "pipe" : "ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			resolve(emptyResult(error instanceof Error ? error.message : String(error)));
			return;
		}

		if (transport === "stdin") {
			child.stdin?.on("error", () => {});
			child.stdin?.end(command);
		}

		let stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		let overflow = false;
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;
		let timedOut = false;
		let aborted = false;
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		let fallback: NodeJS.Timeout | undefined;

		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			if (fallback) clearTimeout(fallback);
			signal?.removeEventListener("abort", onAbort);
			resolve({
				stdout: Buffer.concat(stdoutChunks),
				stderr: Buffer.concat(stderrChunks),
				exitCode,
				timedOut,
				aborted,
				overflow,
			});
		};

		const onAbort = () => {
			if (settled) return;
			aborted = true;
			killTree(child);
			fallback = setTimeout(() => finish(null), 2000);
			fallback.unref();
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			if (overflow) return;
			if (stdoutBytes + chunk.length > MAX_OUTPUT_BYTES) {
				overflow = true;
				stdoutChunks = [];
				const tail = chunk.subarray(Math.max(0, chunk.length - DEFAULT_MAX_BYTES));
				stdoutChunks.push(tail);
				stdoutBytes = tail.length;
				return;
			}
			stdoutChunks.push(chunk);
			stdoutBytes += chunk.length;
		});
		child.stderr?.on("data", (chunk: Buffer) => {
			if (stderrBytes >= MAX_STDERR_BYTES) return;
			const keep = chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes);
			stderrChunks.push(keep);
			stderrBytes += keep.length;
		});
		child.on("error", (error) => {
			stderrChunks.push(Buffer.from(error.message));
			finish(null);
		});
		child.on("close", (code) => finish(code));

		if (signal?.aborted) {
			onAbort();
			return;
		}
		signal?.addEventListener("abort", onAbort, { once: true });

		if (timeoutSeconds !== undefined && timeoutSeconds > 0) {
			timer = setTimeout(() => {
				if (settled) return;
				timedOut = true;
				killTree(child);
				fallback = setTimeout(() => finish(null), 2000);
				fallback.unref();
			}, timeoutSeconds * 1000);
		}
	});
}

async function saveOutput(text: string): Promise<string | undefined> {
	try {
		const dir = await mkdtemp(join(tmpdir(), "pi-bash-"));
		const file = join(dir, "output.txt");
		await writeFile(file, text, "utf8");
		return file;
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	pi.registerTool(
		defineTool({
			name: "bash",
			label: "Bash",
			description: "Run bash. Image stdout -> image.",
			parameters: Type.Object({
				command: Type.String(),
				timeout: Type.Optional(Type.Number({ description: "Seconds" })),
			}),

			async execute(_toolCallId, params, signal, _onUpdate, ctx) {
				const cwd = ctx?.cwd ?? process.cwd();
				if (signal?.aborted) {
					return { content: [{ type: "text" as const, text: "Command aborted" }] };
				}

				const result = await run(params.command, params.timeout, signal, cwd);
				const mime = result.overflow ? undefined : imageMime(result.stdout);
				if (mime) {
					if (ctx?.model && !(ctx.model.input ?? []).includes("image")) {
						return {
							content: [{ type: "text" as const, text: `(${ctx.model.id} cannot read images; image output omitted)` }],
						};
					}
					const resized = await resizeImage(
						result.stdout,
						mime,
						ctx?.model?.inputLimits?.images?.resize ?? FALLBACK_RESIZE,
					);
					if (!resized) {
						return {
							content: [{ type: "text" as const, text: "(image output omitted: could not be resized under the inline image limit)" }],
						};
					}
					const content: Array<
						{ type: "image"; data: string; mimeType: string } | { type: "text"; text: string }
					> = [{ type: "image", data: resized.data, mimeType: resized.mimeType }];
					const notes = [
						resized.wasResized
							? `Image ${resized.width}x${resized.height} (resized from ${resized.originalWidth}x${resized.originalHeight})`
							: `Image ${resized.width}x${resized.height}`,
						result.stderr.toString("utf8").trim(),
					];
					if (result.timedOut) notes.push(`Command timed out after ${params.timeout}s`);
					else if (result.aborted) notes.push("Command aborted");
					else if (result.exitCode !== null && result.exitCode !== 0) {
						notes.push(`Command exited with code ${result.exitCode}`);
					}
					const note = notes.filter(Boolean).join("\n");
					if (note) content.push({ type: "text", text: note });
					return { content };
				}

				let text = result.stdout.toString("utf8");
				const stderr = result.stderr.toString("utf8");
				if (stderr) text += (text ? "\n" : "") + stderr;

				const truncation = truncateTail(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
				let body = truncation.content;
				if (truncation.truncated) {
					const full = result.overflow ? undefined : await saveOutput(text);
					const size =
						truncation.truncatedBy === "lines"
							? `${truncation.outputLines} of ${truncation.totalLines} lines`
							: `${formatSize(truncation.outputBytes)} of ${formatSize(truncation.totalBytes)}`;
					body += `\n\n[Output truncated: ${size}${full ? `. Full output: ${full}` : ""}]`;
				}
				if (!body) body = "(no output)";
				if (result.timedOut) body += `\n\nCommand timed out after ${params.timeout}s`;
				else if (result.aborted) body += "\n\nCommand aborted";
				else if (result.exitCode !== null && result.exitCode !== 0) {
					body += `\n\nCommand exited with code ${result.exitCode}`;
				}

				return { content: [{ type: "text" as const, text: body }] };
			},
		}),
	);
}
