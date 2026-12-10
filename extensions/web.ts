/**
 * Minimal web search + page fetch tools.
 *
 * Search uses the keyless Exa MCP endpoint and falls back to Bing's keyless RSS
 * endpoint. Fetch returns readable text for one URL and falls back to Exa's
 * fetch tool when the direct request fails. The session's own model writes the
 * answer from the returned sources.
 */

import { Type } from "@earendil-works/pi-ai";
import { defineTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
const EXA_URL = process.env.PI_WEB_EXA_URL ?? "https://mcp.exa.ai/mcp";
const BING_URL = process.env.PI_WEB_SEARCH_URL ?? "https://www.bing.com/search";
const BING_MARKET = process.env.PI_WEB_MARKET;
const EXA_ENABLED = process.env.PI_WEB_EXA !== "0";
const SEARCH_TIMEOUT_MS = 15000;
const FETCH_TIMEOUT_MS = 20000;
const DEFAULT_COUNT = 4;
const MAX_SNIPPET = 240;
const MAX_SEARCH_CHARS = 8000;
const DEFAULT_FETCH_CHARS = 8000;

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	mdash: "—",
	ndash: "–",
	hellip: "…",
	rsquo: "'",
	lsquo: "'",
	rdquo: '"',
	ldquo: '"',
};

function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity: string) => {
		if (entity.startsWith("#")) {
			const hex = entity[1] === "x" || entity[1] === "X";
			const code = Number.parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
			return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
		}
		return ENTITIES[entity.toLowerCase()] ?? match;
	});
}

function collapse(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function stripTags(html: string): string {
	return html.replace(/<[^>]*>/g, " ");
}

function stripCdata(text: string): string {
	return text.replace(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/, "$1");
}

function truncate(text: string, limit: number): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit).trimEnd()}… [truncated, ${text.length} chars]`;
}

function signalWithTimeout(caller: AbortSignal | undefined, ms: number): AbortSignal {
	const timer = AbortSignal.timeout(ms);
	return caller ? AbortSignal.any([caller, timer]) : timer;
}

interface Hit {
	title: string;
	url: string;
	snippet: string;
}

// ---------------------------------------------------------------- Exa (MCP)

let exaSession: string | undefined;

function parseMcpBody(body: string, contentType: string): unknown[] {
	if (/text\/event-stream/i.test(contentType) || body.startsWith("event:")) {
		const messages: unknown[] = [];
		for (const block of body.split(/\r?\n\r?\n/)) {
			const data = block
				.split(/\r?\n/)
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart())
				.join("\n");
			if (!data) continue;
			try {
				messages.push(JSON.parse(data));
			} catch {
				// Ignore keep-alive or malformed events.
			}
		}
		return messages;
	}
	try {
		return [JSON.parse(body)];
	} catch {
		return [];
	}
}

async function exaRpc(payload: object, signal: AbortSignal): Promise<{ session?: string; messages: unknown[] }> {
	const response = await fetch(EXA_URL, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...(exaSession ? { "mcp-session-id": exaSession } : {}),
		},
		body: JSON.stringify(payload),
		signal,
	});
	const session = response.headers.get("mcp-session-id") ?? exaSession;
	const body = await response.text();
	if (!response.ok) throw new Error(`Exa MCP HTTP ${response.status}`);
	return { session, messages: parseMcpBody(body, response.headers.get("content-type") ?? "") };
}

function rpcError(messages: unknown[]): string | undefined {
	for (const message of messages) {
		if (message && typeof message === "object" && "error" in message) {
			const error = (message as { error?: { message?: string } }).error;
			return error?.message ?? "unknown MCP error";
		}
	}
	return undefined;
}

function rpcResult(messages: unknown[]): { content?: { type?: string; text?: string }[] } | undefined {
	for (const message of messages) {
		if (message && typeof message === "object" && "result" in message) {
			return (message as { result?: { content?: { type?: string; text?: string }[] } }).result;
		}
	}
	return undefined;
}

async function ensureExaSession(signal: AbortSignal): Promise<void> {
	if (exaSession) return;
	const init = await exaRpc(
		{
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {
				protocolVersion: "2025-06-18",
				capabilities: {},
				clientInfo: { name: "pi-web-extension", version: "0.1.0" },
			},
		},
		signal,
	);
	const error = rpcError(init.messages);
	if (error) throw new Error(error);
	exaSession = init.session;
	if (!exaSession) throw new Error("Exa MCP returned no session id");
	await exaRpc({ jsonrpc: "2.0", method: "notifications/initialized" }, signal);
}

async function callExaTool(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<string> {
	await ensureExaSession(signal);
	const { messages } = await exaRpc(
		{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
		signal,
	);
	const error = rpcError(messages);
	if (error) throw new Error(error);
	const result = rpcResult(messages);
	const text = (result?.content ?? [])
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
	if (!text) throw new Error(`Exa ${name} returned no text`);
	return text;
}

async function exaSearch(query: string, count: number, signal: AbortSignal): Promise<string> {
	try {
		return await callExaTool("web_search_exa", { query, numResults: count }, signal);
	} catch (error) {
		// A stale session id is the common transient failure; retry once.
		if (exaSession) {
			exaSession = undefined;
			return await callExaTool("web_search_exa", { query, numResults: count }, signal);
		}
		throw error;
	}
}

async function exaFetch(url: string, limit: number, signal: AbortSignal): Promise<string> {
	const text = await callExaTool("web_fetch_exa", { urls: [url], maxCharacters: limit }, signal);
	return text;
}

// ---------------------------------------------------------------- Bing (RSS)

function rssField(body: string, tag: string): string {
	const match = body.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
	if (!match) return "";
	return collapse(decodeEntities(stripTags(stripCdata(match[1]))));
}

function parseBingRss(xml: string, limit: number): Hit[] {
	const hits: Hit[] = [];
	for (const match of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
		const body = match[1];
		const url = rssField(body, "link");
		if (!/^https?:\/\//i.test(url)) continue;
		hits.push({
			title: rssField(body, "title") || url,
			url,
			snippet: truncate(rssField(body, "description"), MAX_SNIPPET),
		});
		if (hits.length >= limit) break;
	}
	return hits;
}

function formatHits(query: string, hits: Hit[]): string {
	const lines = hits.map(
		(hit, index) => `${index + 1}. ${hit.title}\n   ${hit.url}${hit.snippet ? `\n   ${hit.snippet}` : ""}`,
	);
	return `Bing results for "${query}":\n\n${lines.join("\n")}`;
}

async function bingSearch(query: string, count: number, signal: AbortSignal): Promise<string> {
	const url = new URL(BING_URL);
	url.searchParams.set("q", query);
	url.searchParams.set("format", "rss");
	if (BING_MARKET) url.searchParams.set("mkt", BING_MARKET);
	const response = await fetch(url, {
		headers: { "user-agent": UA, accept: "application/rss+xml, application/xml, text/xml, */*" },
		redirect: "follow",
		signal,
	});
	if (!response.ok) throw new Error(`Bing HTTP ${response.status}`);
	const hits = parseBingRss(await response.text(), count);
	if (hits.length === 0) throw new Error("Bing returned no parseable results");
	return formatHits(query, hits);
}

// ---------------------------------------------------------------- HTML → text

function htmlToText(html: string): { title: string; text: string } {
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? collapse(decodeEntities(stripTags(stripCdata(titleMatch[1])))) : "";
	const cleaned = html
		.replace(/<script[\s\S]*?<\/script>/gi, " ")
		.replace(/<style[\s\S]*?<\/style>/gi, " ")
		.replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
		.replace(/<svg[\s\S]*?<\/svg>/gi, " ")
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(?:br|hr)\s*\/?>/gi, "\n")
		.replace(/<\/(?:p|div|section|article|header|footer|li|ul|ol|tr|td|th|h[1-6]|blockquote|pre|table|main|nav|aside)>/gi, "\n")
		.replace(/<[^>]*>/g, " ");
	const lines = decodeEntities(cleaned)
		.split("\n")
		.map((line) => collapse(line))
		.filter((line) => line.length > 0);
	return { title, text: lines.join("\n") };
}

// ---------------------------------------------------------------- Tools

// One terse tool: the declaration of each tool ships in every request.
type WebResult = { content: { type: "text"; text: string }[]; details?: Record<string, unknown> };

async function searchWeb(rawQuery: string, signal: AbortSignal | undefined): Promise<WebResult> {
	const query = rawQuery.trim();
	if (!query) return { content: [{ type: "text", text: "search failed: query is empty." }] };
	// No count parameter: the declaration stays small, the default applies.
	const count = DEFAULT_COUNT;
	const timeout = signalWithTimeout(signal, SEARCH_TIMEOUT_MS);

	if (EXA_ENABLED) {
		try {
			const text = await exaSearch(query, count, timeout);
			return {
				content: [{ type: "text", text: truncate(text, MAX_SEARCH_CHARS) }],
				details: { query, provider: "exa", count },
			};
		} catch {
			// Fall through to the keyless Bing endpoint.
		}
	}

	try {
		const text = await bingSearch(query, count, signalWithTimeout(signal, SEARCH_TIMEOUT_MS));
		return { content: [{ type: "text", text }], details: { query, provider: "bing", count } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			content: [
				{
					type: "text",
					text: `search failed: ${message}. Exa was ${EXA_ENABLED ? "unavailable" : "disabled"}.`,
				},
			],
		};
	}
}

async function fetchUrl(rawUrl: string, signal: AbortSignal | undefined): Promise<WebResult> {
	let target: URL;
	try {
		target = new URL(rawUrl);
	} catch {
		return { content: [{ type: "text", text: `fetch failed: invalid URL: ${rawUrl}` }] };
	}
	if (target.protocol !== "http:" && target.protocol !== "https:") {
		return { content: [{ type: "text", text: "fetch failed: only http(s) URLs are supported." }] };
	}

	// No size parameter: the declaration stays small, the default applies.
	const limit = DEFAULT_FETCH_CHARS;
	let directError = "";
	try {
		const response = await fetch(target, {
			headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8" },
			redirect: "follow",
			signal: signalWithTimeout(signal, FETCH_TIMEOUT_MS),
		});
		const contentType = response.headers.get("content-type") ?? "";
		const body = await response.text();
		if (response.ok) {
			if (/html/i.test(contentType)) {
				const { title, text } = htmlToText(body);
				if (text.length > 0) {
					const header = title ? `# ${title}\n${target.href}\n\n` : `${target.href}\n\n`;
					return { content: [{ type: "text", text: header + truncate(text, limit) }] };
				}
			} else if (body.length > 0) {
				const text = /json|xml|javascript|plain/i.test(contentType)
					? body
					: `(${contentType.split(";")[0] || "unknown content type"}, showing raw text)\n${body}`;
				return { content: [{ type: "text", text: `${target.href}\n\n${truncate(text, limit)}` }] };
			}
		}
		directError = response.ok ? "no readable text" : `HTTP ${response.status}`;
	} catch (error) {
		directError = error instanceof Error ? error.message : String(error);
	}

	if (EXA_ENABLED) {
		try {
			const text = await exaFetch(target.href, limit, signalWithTimeout(signal, FETCH_TIMEOUT_MS));
			return { content: [{ type: "text", text: truncate(text, limit) }], details: { url: target.href, provider: "exa" } };
		} catch {
			// Report the direct failure below.
		}
	}

	return {
		content: [
			{
				type: "text",
				text: `fetch failed: ${directError}${EXA_ENABLED ? " (Exa fetch also unavailable)" : ""}`,
			},
		],
	};
}

const web = defineTool({
	name: "web",
	label: "Web",
	description: "Search the web, or fetch the page when the input is an http(s) URL.",
	promptSnippet: "Search the web or fetch a URL",
	promptGuidelines: ["Call web with a query to search, or with an http(s) URL to read that page."],
	parameters: Type.Object({ input: Type.String() }),

	async execute(_toolCallId, params, signal) {
		const input = params.input.trim();
		if (/^https?:\/\//i.test(input)) return fetchUrl(input, signal);
		return searchWeb(input, signal);
	},
});

export default function (pi: ExtensionAPI) {
	pi.registerTool(web);
}
