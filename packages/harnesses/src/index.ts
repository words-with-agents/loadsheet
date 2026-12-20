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
import { hostAdapters, hostStores } from "./host-code.ts";
import { hostPulls as pullStore } from "./host-pulls.ts";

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
export {
  githubPullsPath,
  githubRows,
  type GithubGone,
  type GithubPull,
  type GithubPulls,
} from "./host-pulls.ts";
export { hostAdapters, type HostAdapter } from "./host-code.ts";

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

const hosts = hostAdapters.map((adapter) => {
  const stores = hostStores(adapter);
  return { ...stores, pulls: pullStore(stores) };
});

/** Session stores no built-in harness owns: the databases of the hosts that drive agents, with their threads' titles and pull requests. */
export const sessionStores = hosts.flatMap(({ usage, titles, pulls }) => [usage, titles, pulls]);

/** The hosts' database stores of the agents they drive. */
export const hostUsageStores = hosts.map(({ usage }) => usage);

/** The hosts' thread lineage stores, naming which thread opened which. */
export const hostLineage = hosts.map(({ lineage }) => lineage);

/** The hosts' thread title stores. */
export const hostTitles = hosts.map(({ titles }) => titles);

/** The hosts' pull request stores. */
export const hostPullStores = hosts.map(({ pulls }) => pulls);

/** Tools that drive other harnesses' sessions and keep a record of each: the hosts and Paseo. */
export const sessionDrivers = [...hosts.map(({ pi }) => pi), paseo] as const;

export const findHarness = (id: string) => harnesses.find((harness) => harness.id === id);
