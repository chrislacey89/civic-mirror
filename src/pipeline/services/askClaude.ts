import { AnthropicClient, AnthropicLanguageModel } from "@effect/ai-anthropic";
import { Config, ConfigProvider, Effect, Layer, type Schema } from "effect";
import { AiError, LanguageModel, type Response } from "effect/ai";
import { FetchHttpClient } from "effect/http";
import type { WrittenDraft } from "#/pipeline/checks/types.ts";
import { LlmError } from "#/pipeline/errors.ts";

/** One question for a Claude model, answered in the shape of `schema`. */
export interface ClaudeAsk<A, E extends Record<string, unknown>> {
	/** What the call is for, as a warning names it. */
	readonly role: "ledger" | "writer" | "judge" | "labeller";
	readonly modelId: string;
	readonly settings: ClaudeSettings;
	readonly system: string;
	readonly prompt: string;
	readonly schema: Schema.Codec<A, E>;
	/** Aborts the HTTP request when it fires. */
	readonly signal?: AbortSignal | undefined;
}

/**
 * How a call runs its model. There is no temperature: Claude's current models
 * refuse one, so nothing here makes two calls give the same answer.
 */
export type ClaudeSettings = Pick<
	typeof AnthropicLanguageModel.Config.Service,
	"output_config" | "thinking"
>;

/** A reply, with what a draft records of the call that made it. */
export interface ClaudeAnswer<A>
	extends Pick<WrittenDraft, "finishReason" | "usage"> {
	readonly value: A;
	/** Whether another model answered than the one asked for. */
	readonly swapped: boolean;
}

/**
 * Asks a Claude model once. It never retries: `callRetry` in
 * SummarizationService is the one place a call is asked again. A failure
 * rejects with an `LlmError` that says whether asking again could help.
 *
 * Effect teaching note: `LanguageModel` is Effect's provider-neutral service
 * and `AnthropicLanguageModel` the layer that implements it. The program is
 * run here, so its callers stay plain async functions; handing `signal` to
 * `runPromise` interrupts the fiber, which aborts the `fetch` it is waiting on.
 */
export function askClaude<A, E extends Record<string, unknown>>(
	ask: ClaudeAsk<A, E>,
): Promise<ClaudeAnswer<A>> {
	const program = LanguageModel.generateObject({
		schema: ask.schema,
		prompt: [
			{ role: "system", content: ask.system },
			{ role: "user", content: [{ type: "text", text: ask.prompt }] },
		],
	}).pipe(
		Effect.map((reply) => ({
			value: reply.value,
			finishReason: reply.finishReason,
			usage: {
				inputTokens: reply.usage.inputTokens.total ?? null,
				outputTokens: reply.usage.outputTokens.total ?? null,
				reasoningTokens: thinkingTokensOf(reply.content),
			},
			swapped: warnedOfSwap({
				role: ask.role,
				requested: ask.modelId,
				answered: answeredBy(reply.content),
			}),
		})),
		Effect.provide(modelLayer(ask)),
		Effect.mapError((error) => asLlmError(ask.modelId, error)),
	);
	return Effect.runPromise(program, { signal: ask.signal });
}

/** What a reply is made of when the model was given no tools. */
type ReplyParts = readonly Response.Part<Record<never, never>, "deferred">[];

/**
 * The key is read from ANTHROPIC_API_KEY when a call is made: Effect's default
 * provider would keep the environment as it was at the process's first read.
 */
function modelLayer({
	modelId,
	settings,
}: Pick<ClaudeAsk<never, never>, "modelId" | "settings">) {
	return AnthropicLanguageModel.layer({
		model: modelId,
		config: settings,
	}).pipe(
		Layer.provide(
			AnthropicClient.layerConfig({
				apiKey: Config.Redacted("ANTHROPIC_API_KEY"),
			}),
		),
		Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv())),
		Layer.provide(FetchHttpClient.layer),
	);
}

/** The model that wrote a reply, as the reply itself names it. */
function answeredBy(parts: ReplyParts): string {
	const named = parts.filter((part) => part.type === "response-metadata");
	return named.at(-1)?.modelId ?? "an unnamed model";
}

/** Tokens spent thinking, which Effect's own usage leaves out for Claude. */
function thinkingTokensOf(parts: ReplyParts): number | null {
	const finish = parts.find((part) => part.type === "finish");
	const usage = finish?.metadata.anthropic?.usage;
	return usage?.output_tokens_details?.thinking_tokens ?? null;
}

/**
 * Warns when another model answered than the one asked for, and says whether
 * one did. A vendor can route a retired model's name to its replacement and
 * still return a normal reply, so the name asked for proves nothing.
 */
function warnedOfSwap(call: {
	role: string;
	requested: string;
	answered: string;
}): boolean {
	if (sameModel(call.requested, call.answered)) return false;
	console.warn(
		`[${call.role}] asked for ${call.requested}, but ${call.answered} answered`,
	);
	return true;
}

/** A dated snapshot ("claude-haiku-4-5-20251001") is the model it is cut from. */
function sameModel(requested: string, answered: string): boolean {
	return answered.replace(/-\d{8}$/, "") === requested.replace(/-\d{8}$/, "");
}

function asLlmError(
	model: string,
	error: AiError.AiError | Config.ConfigError,
): LlmError {
	if (!AiError.isAiError(error)) {
		return new LlmError({ model, message: error.message, retryable: false });
	}
	return new LlmError({
		model,
		message: error.message,
		retryable: worthAskingAgain(error),
		retryAfter: error.retryAfter,
	});
}

/**
 * Whether the same call could succeed if made again: a rate limit, an
 * overloaded or unreachable API, or a reply that did not fit the schema.
 * Effect calls a reply it cannot read final, but one is worth another try:
 * Claude ends a reply that broke the schema with a stop reason the library
 * does not know (`schema_enforcement_failed`), and asking again can succeed.
 */
function worthAskingAgain(error: AiError.AiError): boolean {
	return error.isRetryable || error.reason._tag === "InvalidResponseError";
}
