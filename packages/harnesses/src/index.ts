import { claudeCode } from "./claude-code.ts";
import { codex } from "./codex.ts";
import { copilot } from "./copilot.ts";
import { copilotChat } from "./copilot-chat.ts";
import { cursor } from "./cursor.ts";
import { gemini } from "./gemini.ts";
import { grok } from "./grok.ts";
import { kiro } from "./kiro.ts";
import { windsurf } from "./windsurf.ts";
import { opencode } from "./opencode.ts";
import { paseo } from "./paseo.ts";
import { pi } from "./pi.ts";
import { t3Code, t3Pi, t3Titles } from "./t3-code.ts";
import { t3Pulls } from "./t3-pulls.ts";

export {
  claudeCode,
  claudeCodeAgentChars,
  claudeCodeDescription,
  claudeCodeListedChars,
} from "./claude-code.ts";
export { CLAUDE_CODE_RETENTION_DAYS, claudeConfigDir } from "./claude-code-machine.ts";
export { claudeTranscripts, instructionName, type ClaudeState } from "./claude-code-transcripts.ts";
export {
  FLEETRC_MANIFEST,
  readManagers,
  SKILLS_LOCK,
  skillsLockPath,
  type Manager,
} from "./managed.ts";
export { codex, codexDescription, codexListedChars, codexMcpName } from "./codex.ts";
export { readCodexConfig, type CodexConfig } from "./codex-toml.ts";
export { copilot, copilotHome, copilotListedChars } from "./copilot.ts";
export { copilotChat, copilotChatListedChars } from "./copilot-chat.ts";
export { copilotChatTranscripts } from "./copilot-chat-transcripts.ts";
export { copilotTranscripts } from "./copilot-transcripts.ts";
export { cursor } from "./cursor.ts";
export { gemini } from "./gemini.ts";
export { grok } from "./grok.ts";
export { NO_USAGE } from "./inventory.ts";
export {
  AGENT_IDS,
  agentLocations,
  agentOfHarness,
  GROK_INSTRUCTION_FILES,
  HARNESS_AGENT,
  isAgentId,
  vscodeDataDirs,
  type AgentId,
  type AgentLocations,
  type Folders,
  type HooksCell,
  type InstructionFiles,
  type McpCell,
  type MemoryCell,
} from "./locations.ts";
export { kiro } from "./kiro.ts";
export { windsurf } from "./windsurf.ts";
export { opencode } from "./opencode.ts";
export { pi } from "./pi.ts";
export { piSessionId, piTranscripts } from "./pi-transcripts.ts";
export { CODEX_INSTRUCTIONS, codexTranscripts, type CodexState } from "./codex-transcripts.ts";
export { packInventory, type PackListing } from "./pack.ts";
export { readSkillMd, type SkillMd } from "./skill-md.ts";
export { grokSessions } from "./grok-sessions.ts";
export { opencodeDb } from "./opencode-db.ts";
export { paseo } from "./paseo.ts";
export { T3_CODE, t3Code, t3Lineage, t3Titles } from "./t3-code.ts";
export {
  githubPullsPath,
  githubRows,
  PULL_KEYS_QUERY,
  PULLS_QUERY,
  t3Pulls,
  type GithubGone,
  type GithubPull,
  type GithubPulls,
} from "./t3-pulls.ts";

/** Every built-in harness. */
export const harnesses = [
  claudeCode,
  codex,
  grok,
  copilot,
  copilotChat,
  pi,
  opencode,
  cursor,
  gemini,
  kiro,
  windsurf,
] as const;

/** Session stores no built-in harness owns: T3 Code's database of the agents it drives and their pull requests. */
export const sessionStores = [t3Code, t3Titles, t3Pulls] as const;

/** Tools that drive other harnesses' sessions and keep a record of each: Paseo. */
export const sessionDrivers = [t3Pi, paseo] as const;

export const findHarness = (id: string) => harnesses.find((harness) => harness.id === id);
