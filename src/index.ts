/** Library entry: `import { call } from "api-anything"`. */

export {
  type AgentAction,
  type AgentDecision,
  type AgentElement,
  type AgentHistoryEntry,
  type AgentItem,
  type AgentPage,
  type AgentPlanInput,
  type AgentQuestion,
  type AgentQuestionKind,
  type AgentQuestionOption,
  type AgentRect,
  type AgentTask,
  type AgentVerification,
  type AgentViewport,
  DEFAULT_SEARCH_URL,
  decideVerification,
  isFinalActionName,
  isLoginPage,
  isPaymentPage,
  isSensitiveElement,
  labelMatchScore,
  parseAgentTask,
  planAgentStep,
  type ResolvedSite,
} from "./agent.js";
export { defaultOcrEngine, ocrStatus, verifyClickWithOcr } from "./agent-ocr.js";
export {
  AGENT_PORT,
  AgentEngine,
  type AgentServed,
  type AgentServeOptions,
  EXTENSION_ID,
  EXTENSION_ORIGIN,
  serveAgent,
} from "./agent-serve.js";
export { type BatchItem, type BatchOptions, type BatchResult, callReads } from "./batch.js";
export { browserAvailable, browserChoice, closeBrowser } from "./browser.js";
export { classify } from "./classify.js";
export { describeOperation, type OperationDescription } from "./describe.js";
export {
  type CallOptions,
  type CallResult,
  call,
  heal,
  type NextAction,
  type NextCall,
  type Retry,
  type Tier,
  type WriteStatus,
} from "./execute.js";
export { type AddInput, addOperation, capturePage, healOperation } from "./heal.js";
export { learnOperation, rankCandidates } from "./learn.js";
export { prepareLink } from "./links.js";
export { createServer, serveStdio } from "./mcp.js";
export {
  type AnswerInput,
  isStopCommand,
  Pilot,
  type PilotBrowser,
  PilotBusyError,
  type PilotCatalog,
  type PilotDeps,
  PilotError,
  type PilotQuestion,
  type PilotSiteCandidate,
  type PilotSnapshot,
  type PilotState,
  type PilotTask,
  type SiteGuide,
} from "./pilot.js";
export { createPlaywrightPilot, type PlaywrightPilotOptions, pilotProfileDir } from "./pilot-browser.js";
export { createPilotCatalog } from "./pilot-catalog.js";
export { parseTask } from "./pilot-parse.js";
export { PILOT_PORT, type PilotServed, type PilotServeOptions, servePilot } from "./pilot-serve.js";
export { pull, search } from "./registry.js";
export { shutdown } from "./report.js";
export {
  type GetResultOptions,
  getResult,
  type ResultCursor,
  type ResultSlice,
  type ResultView,
  type Truncation,
} from "./results.js";
export {
  type Match,
  type Operation,
  type OperationLink,
  type Param,
  parseSite,
  type Request,
  type ResponseSpec,
  type Site,
  type Slot,
  type Trigger,
} from "./spec.js";
export { exportSite, listSites, loadSite, saveSite } from "./store.js";
export type { CaptureResult, Exchange, StoredCookie, TriggerStep } from "./types.js";
