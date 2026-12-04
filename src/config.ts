import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type HandoffMode = "ask" | "manual" | "off";

export interface HandoffLimits {
  maxFilesPerTask: number;
  maxFileBytes: number;
  maxPackBytes: number;
  maxResponseBytes: number;
  maxSectionReadBytes: number;
}

export interface HandoffConfig {
  enabled: boolean;
  mode: HandoffMode;
  desktopAppPath: string;
  autoLaunchDesktop: boolean;
  defaultModelHint: string;
  limits: HandoffLimits;
}

export const DEFAULT_CONFIG: HandoffConfig = {
  enabled: true,
  mode: "ask",
  desktopAppPath: "",
  autoLaunchDesktop: true,
  defaultModelHint: "Gemini 2.5 Pro / Thinking",
  limits: {
    maxFilesPerTask: 20,
    maxFileBytes: 40_000,
    maxPackBytes: 120_000,
    maxResponseBytes: 4_000,
    maxSectionReadBytes: 24_000,
  },
};

export function getHandoffHomeDir(): string {
  const envHome = process.env.GEMINI_HANDOFF_HOME?.trim();
  if (envHome) {
    return path.resolve(envHome);
  }
  return path.join(os.homedir(), ".gemini-handoff");
}

export function getConfigPath(): string {
  return path.join(getHandoffHomeDir(), "config.json");
}

function clampNumber(val: unknown, fallback: number, min: number, max: number): number {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(val)));
}

export function loadConfig(): HandoffConfig {
  const cfgPath = getConfigPath();
  try {
    if (!fs.existsSync(cfgPath)) {
      return structuredClone(DEFAULT_CONFIG);
    }
    const raw = fs.readFileSync(cfgPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<HandoffConfig>;
    const mode: HandoffMode =
      parsed.mode === "ask" || parsed.mode === "manual" || parsed.mode === "off"
        ? parsed.mode
        : DEFAULT_CONFIG.mode;

    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : DEFAULT_CONFIG.enabled,
      mode,
      desktopAppPath:
        typeof parsed.desktopAppPath === "string"
          ? parsed.desktopAppPath
          : DEFAULT_CONFIG.desktopAppPath,
      autoLaunchDesktop:
        typeof parsed.autoLaunchDesktop === "boolean"
          ? parsed.autoLaunchDesktop
          : DEFAULT_CONFIG.autoLaunchDesktop,
      defaultModelHint:
        typeof parsed.defaultModelHint === "string" && parsed.defaultModelHint.trim()
          ? parsed.defaultModelHint.trim()
          : DEFAULT_CONFIG.defaultModelHint,
      limits: {
        maxFilesPerTask: clampNumber(
          parsed.limits?.maxFilesPerTask,
          DEFAULT_CONFIG.limits.maxFilesPerTask,
          1,
          50
        ),
        maxFileBytes: clampNumber(
          parsed.limits?.maxFileBytes,
          DEFAULT_CONFIG.limits.maxFileBytes,
          1_000,
          200_000
        ),
        maxPackBytes: clampNumber(
          parsed.limits?.maxPackBytes,
          DEFAULT_CONFIG.limits.maxPackBytes,
          4_000,
          500_000
        ),
        maxResponseBytes: clampNumber(
          parsed.limits?.maxResponseBytes,
          DEFAULT_CONFIG.limits.maxResponseBytes,
          1_000,
          16_000
        ),
        maxSectionReadBytes: clampNumber(
          parsed.limits?.maxSectionReadBytes,
          DEFAULT_CONFIG.limits.maxSectionReadBytes,
          2_000,
          64_000
        ),
      },
    };
  } catch (err) {
    process.stderr.write(
      `[gemini-handoff] Failed to load config, falling back to defaults: ${String(err)}\n`
    );
    return structuredClone(DEFAULT_CONFIG);
  }
}

export function saveConfig(patch: Partial<HandoffConfig>): HandoffConfig {
  const current = loadConfig();
  const next: HandoffConfig = {
    ...current,
    ...patch,
    limits: {
      ...current.limits,
      ...(patch.limits ?? {}),
    },
  };
  if (next.mode === "off") {
    next.enabled = false;
  } else if (patch.mode && patch.enabled === undefined) {
    next.enabled = true;
  }

  const homeDir = getHandoffHomeDir();
  fs.mkdirSync(homeDir, { recursive: true });
  const cfgPath = getConfigPath();
  const tmpPath = `${cfgPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, cfgPath);
  return next;
}
