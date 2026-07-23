import type { CodingEngine } from "@borge-labs/ai-dev-team-core";
import { MockEngine } from "./mock-engine.js";
import { PiSdkEngine } from "./pi-sdk-engine.js";

export type EngineSelection = "mock" | "pi";

export function createEngine(selection: EngineSelection = "mock"): CodingEngine {
  if (selection === "pi") return new PiSdkEngine();
  return new MockEngine();
}

export { MockEngine } from "./mock-engine.js";
export { PiSdkEngine } from "./pi-sdk-engine.js";

