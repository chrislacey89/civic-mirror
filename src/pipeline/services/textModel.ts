import { anthropic } from "@ai-sdk/anthropic";
import { google } from "@ai-sdk/google";
import type { LanguageModel } from "ai";
import { Predicate } from "effect";

/**
 * The model a text call runs on, by its id's vendor prefix. Each provider
 * reads its own key from the environment: ANTHROPIC_API_KEY for Claude,
 * GOOGLE_GENERATIVE_AI_API_KEY for Gemini.
 */
export function textModel(modelId: string): LanguageModel {
	if (modelId.startsWith("claude-")) return anthropic(modelId);
	if (modelId.startsWith("gemini-")) return google(modelId);
	throw new Error(`no provider for model "${modelId}"`);
}

/**
 * Warns when another model answered than the one asked for, and says whether
 * one did. A vendor can route a retired model's name to its replacement and
 * still return a normal reply, so the name asked for proves nothing.
 */
export function warnedOfSwap(call: {
	/** What the call is for, as the warning names it. */
	role: string;
	requested: string;
	response: { modelId: string; body?: unknown };
}): boolean {
	const answered = answeredBy(call.response);
	if (sameModel(call.requested, answered)) return false;
	console.warn(
		`[${call.role}] asked for ${call.requested}, but ${answered} answered`,
	);
	return true;
}

/**
 * The model that wrote a reply. The Gemini provider repeats the requested name
 * in `modelId`; the model that answered is only in the body's `modelVersion`.
 */
function answeredBy(response: { modelId: string; body?: unknown }): string {
	const { body } = response;
	if (
		Predicate.hasProperty(body, "modelVersion") &&
		Predicate.isString(body.modelVersion)
	) {
		return body.modelVersion;
	}
	return response.modelId;
}

/** A dated snapshot ("claude-haiku-4-5-20251001") is the model it is cut from. */
function sameModel(requested: string, answered: string): boolean {
	return answered.replace(/-\d{8}$/, "") === requested.replace(/-\d{8}$/, "");
}
