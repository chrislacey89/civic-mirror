import { describe, expect, it } from "vitest";
import { gatedFor, type Judge, judgeFingerprint } from "./judge.ts";
import { prePublish } from "./prePublish.ts";

const base = {
	model: "gemini-2.5-pro",
	prompt: "Check the draft.",
	settings: { temperature: 0 },
};

describe("judgeFingerprint", () => {
	it("is the same for the same model, prompt and settings, whatever their key order", () => {
		expect(
			judgeFingerprint({
				...base,
				settings: { temperature: 0, topP: 1 },
			}),
		).toBe(
			judgeFingerprint({
				...base,
				settings: { topP: 1, temperature: 0 },
			}),
		);
	});

	it.each([
		["model", { ...base, model: "gemini-2.5-flash" }],
		["prompt", { ...base, prompt: "Check the draft again." }],
		["settings", { ...base, settings: { temperature: 0.2 } }],
	])("changes when the %s changes", (_, changed) => {
		expect(judgeFingerprint(changed)).not.toBe(judgeFingerprint(base));
	});
});

describe("gatedFor", () => {
	it("gates A5 alone on a meeting with documents", () => {
		expect(
			gatedFor({
				meetingContext: "Town Council, 2026-05-11",
				sources: [
					{ kind: "documents", text: "Minutes." },
					{ kind: "transcript", text: "Captions." },
				],
			}),
		).toEqual(["A5"]);
	});

	it("gates nothing on a transcript-only meeting", () => {
		expect(
			gatedFor({
				meetingContext: "Town Council, 2026-05-11",
				sources: [{ kind: "transcript", text: "Captions." }],
			}),
		).toEqual([]);
	});

	it("so a judge's A2 fail flags a meeting with documents and does not hold it", async () => {
		const pass = { outcome: "pass" } as const;
		const judge: Judge = {
			fingerprint: "fp-1",
			run: async () => ({
				verdicts: {
					A2: { outcome: "fail", evidence: "sensibly suggested" },
					A4: pass,
					A5: pass,
				},
			}),
		};
		const outcome = await prePublish({
			draft: {
				highlights: ["Council approves paving bid"],
				prose: "The council sensibly suggested the bid.",
				finishReason: "stop",
				usage: null,
			},
			context: {
				input: {
					meetingContext: "Town Council, 2026-05-11",
					sources: [{ kind: "documents", text: "Minutes." }],
				},
				ledger: [],
				officials: [],
			},
			revise: async () => {
				throw new Error("no revision");
			},
			cap: 1,
			checks: [{ owns: ["A2", "A5"], run: () => ({ A2: pass, A5: pass }) }],
			judge,
		});
		expect(outcome).toMatchObject({
			kind: "publish-flagged",
			styleFails: ["A2"],
		});
	});
});
