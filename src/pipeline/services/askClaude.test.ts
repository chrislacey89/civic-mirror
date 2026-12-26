import { Schema } from "effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { askClaude } from "./askClaude.ts";
import { claudeReply, fakeClaudeApi } from "./fakeClaudeApi.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

const ask = {
	role: "writer",
	modelId: "claude-opus-5-6",
	settings: { output_config: { effort: "medium" } },
	system: "Be brief.",
	prompt: "Say hi.",
	schema: Schema.Struct({ text: Schema.String }),
} as const;

/** Whether a reply from `answered` counts as a swap, and what was warned. */
async function askedOf(requested: string, answered: string) {
	fakeClaudeApi(() => claudeReply(answered, { text: "hi" }));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const { swapped } = await askClaude({ ...ask, modelId: requested });
	return { swapped, warned: warn.mock.calls.flat().join("\n") };
}

describe("askClaude", () => {
	it.each([
		["the same name", "claude-opus-5-6", "claude-opus-5-6"],
		["a dated snapshot of it", "claude-haiku-4-5", "claude-haiku-4-5-20251001"],
	])("says nothing when %s answers", async (_, requested, answered) => {
		expect(await askedOf(requested, answered)).toEqual({
			swapped: false,
			warned: "",
		});
	});

	it("warns and says so when a sibling whose name starts with the requested one answers", async () => {
		expect(await askedOf("claude-opus-5", "claude-opus-5-6")).toEqual({
			swapped: true,
			warned: "[writer] asked for claude-opus-5, but claude-opus-5-6 answered",
		});
	});

	it("sends nothing, and names the variable, when no key is set", async () => {
		const sent = fakeClaudeApi(() => claudeReply("claude-opus-5-6", {}));
		vi.stubEnv("ANTHROPIC_API_KEY", undefined);
		await expect(askClaude(ask)).rejects.toMatchObject({
			_tag: "LlmError",
			retryable: false,
			message: expect.stringContaining("ANTHROPIC_API_KEY"),
		});
		expect(sent).toHaveLength(0);
	});
});
