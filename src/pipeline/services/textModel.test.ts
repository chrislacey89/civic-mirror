import { afterEach, describe, expect, it, vi } from "vitest";
import { textModel, warnedOfSwap } from "./textModel.ts";

afterEach(() => vi.restoreAllMocks());

function warningFor(call: Omit<Parameters<typeof warnedOfSwap>[0], "role">) {
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	const swapped = warnedOfSwap({ role: "writer", ...call });
	return { swapped, warned: warn.mock.calls.flat().join("\n") };
}

describe("warnedOfSwap", () => {
	// The reply Google gave on 2026-12-24 to a call for gemini-2.5-pro.
	it("reads the model that answered from a Gemini reply's body, since its modelId repeats the request", () => {
		const { swapped, warned } = warningFor({
			requested: "gemini-2.5-pro",
			response: {
				modelId: "gemini-2.5-pro",
				body: { modelVersion: "gemini-3.8-flash" },
			},
		});
		expect(swapped).toBe(true);
		expect(warned).toBe(
			"[writer] asked for gemini-2.5-pro, but gemini-3.8-flash answered",
		);
	});

	it.each([
		["the same name", "claude-opus-5-6", "claude-opus-5-6"],
		["a dated snapshot of it", "claude-haiku-4-5", "claude-haiku-4-5-20251001"],
	])("says nothing when %s answers", (_, requested, modelId) => {
		const { swapped, warned } = warningFor({
			requested,
			response: { modelId },
		});
		expect(swapped).toBe(false);
		expect(warned).toBe("");
	});

	it("counts a sibling whose name starts with the requested one as another model", () => {
		const { swapped } = warningFor({
			requested: "gemini-3.5-flash",
			response: {
				modelId: "gemini-3.5-flash",
				body: { modelVersion: "gemini-3.5-flash-lite" },
			},
		});
		expect(swapped).toBe(true);
	});
});

describe("textModel", () => {
	it("refuses a model of a vendor it has no provider for", () => {
		expect(() => textModel("gpt-6-sol")).toThrow('"gpt-6-sol"');
	});
});
