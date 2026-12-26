import type { ResolvedConfig } from "./types.ts";

// Filled from resolveConfig() at build time so importing the defaults runs no validators.
declare const __DEFAULT_CONFIG__: ResolvedConfig;
export const defaultConfig: ResolvedConfig = __DEFAULT_CONFIG__;
