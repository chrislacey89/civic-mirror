import { vi } from "vitest";

/** One request a call sent: where, its decoded JSON body and its signal. */
export interface SentRequest {
	readonly url: string;
	readonly body: Record<string, unknown>;
	readonly signal: AbortSignal | null | undefined;
}

/**
 * Test support: answers every request to the Claude API with `answer`, and
 * records what was sent. Undo it with `vi.unstubAllGlobals()` and
 * `vi.unstubAllEnvs()`.
 */
export function fakeClaudeApi(
	answer: (request: SentRequest, index: number) => Response | Promise<Response>,
): SentRequest[] {
	const sent: SentRequest[] = [];
	vi.stubEnv("ANTHROPIC_API_KEY", "test-key");
	vi.stubGlobal("fetch", async (url: string | URL, init: RequestInit) => {
		const text = await new Response(init.body).text();
		const request = {
			url: String(url),
			body: JSON.parse(text),
			signal: init.signal,
		};
		sent.push(request);
		return answer(request, sent.length - 1);
	});
	return sent;
}

/** A Messages API reply from `model` whose text is `output` as JSON. */
export function claudeReply(
	model: string,
	output: unknown,
	usage: Record<string, unknown> = {},
): Response {
	return Response.json({
		type: "message",
		id: "msg_1",
		role: "assistant",
		model,
		content: [{ type: "text", text: JSON.stringify(output) }],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 5, ...usage },
	});
}

/** An error reply, as the Messages API words one. */
export function claudeError(
	status: number,
	type: string,
	headers: Record<string, string> = {},
): Response {
	return Response.json(
		{ type: "error", error: { type, message: `${type} message` } },
		{ status, headers },
	);
}

/** A reply that never comes; it fails as `fetch` does when the call is aborted. */
export function noReply({ signal }: SentRequest): Promise<Response> {
	return new Promise((_, reject) => {
		signal?.addEventListener("abort", () => reject(signal.reason));
	});
}
