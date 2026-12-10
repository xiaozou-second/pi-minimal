import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Channels = { terminal: boolean; desktop: boolean; bell: boolean; sound: boolean; ui: boolean };

const DEFAULT_CONFIG = {
  enabled: true,
  onlyWhenInteractive: true,
  title: "π",
  body: "",
  channels: { terminal: false, desktop: false, bell: true, sound: false, ui: false } as Channels,
  bell: { repeat: 3, intervalMs: 250 },
  sound: { frequencyHz: 880, durationMs: 180, repeat: 3, intervalMs: 140 },
  events: { settle: true, compact: true, ask: true },
  attentionTools: ["ask_user", "askuser", "question", "approval", "approve", "permission", "confirm"],
};

type Config = typeof DEFAULT_CONFIG;
type PartialConfig = {
  [K in keyof Config]?: Config[K] extends object ? Partial<Config[K]> : Config[K];
};

function loadConfig(): Config {
  const path = join(getAgentDir(), "extensions", "notify.json");
  if (!existsSync(path)) return DEFAULT_CONFIG;
  try {
    const raw = JSON.parse(readFileSync(path, "utf-8")) as PartialConfig;
    return {
      ...DEFAULT_CONFIG,
      ...raw,
      channels: { ...DEFAULT_CONFIG.channels, ...raw.channels },
      bell: { ...DEFAULT_CONFIG.bell, ...raw.bell },
      sound: { ...DEFAULT_CONFIG.sound, ...raw.sound },
      events: { ...DEFAULT_CONFIG.events, ...raw.events },
      attentionTools: raw.attentionTools ?? DEFAULT_CONFIG.attentionTools,
    };
  } catch (error) {
    console.error(`Warning: bad notify config at ${path}: ${String(error)}`);
    return DEFAULT_CONFIG;
  }
}


// PowerShell single-quoted literal: only ' needs escaping.
const ps = (value: string) => `'${value.replaceAll("'", "''")}'`;

const POWERSHELL_AUMID =
  "{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe";

// ToastText02 with .Item(0), the array form breaks PowerShell 5.1 on Windows 10.
function windowsToastScript(title: string, body: string): string {
  const ns = "Windows.UI.Notifications";
  const mgr = `[${ns}.ToastNotificationManager, ${ns}, ContentType = WindowsRuntime]`;
  return [
    `${mgr} > $null`,
    `$x = [${ns}.ToastNotificationManager]::GetTemplateContent([${ns}.ToastTemplateType]::ToastText02)`,
    `$n = $x.GetElementsByTagName('text')`,
    `$null = $n.Item(0).AppendChild($x.CreateTextNode(${ps(title)}))`,
    `$null = $n.Item(1).AppendChild($x.CreateTextNode(${ps(body)}))`,
    `[${ns}.ToastNotificationManager]::CreateToastNotifier(${ps(POWERSHELL_AUMID)}).Show([${ns}.ToastNotification]::new($x))`,
  ].join("; ");
}

function run(command: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: 10_000 }, (error) => resolve(!error));
  });
}

function toastEnabled(): boolean | undefined {
  if (process.platform !== "win32") return undefined;
  try {
    const out = execFileSync("reg", [
      "query",
      "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\PushNotifications",
      "/v",
      "ToastEnabled",
    ], { encoding: "utf-8" });
    return /ToastEnabled\s+REG_DWORD\s+0x1/i.test(out);
  } catch {
    return undefined;
  }
}

async function sendDesktop(title: string, body: string): Promise<boolean> {
  if (process.platform === "win32") {
    return run("powershell.exe", ["-NoProfile", "-Command", windowsToastScript(title, body)]);
  }
  if (process.platform === "darwin") {
    return run("osascript", [
      "-e",
      `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`,
    ]);
  }
  return run("notify-send", [title, body]);
}

async function playSound(config: Config): Promise<boolean> {
  const { frequencyHz, durationMs, intervalMs } = config.sound;
  const repeat = Math.max(1, Math.trunc(config.sound.repeat));
  if (process.platform === "win32") {
    // Original plain console beep; repeat three times.
    const steps: string[] = [];
    for (let i = 0; i < repeat; i++) {
      steps.push(`[console]::beep(${frequencyHz}, ${durationMs})`);
      if (i < repeat - 1) steps.push(`Start-Sleep -Milliseconds ${intervalMs}`);
    }
    return run("powershell.exe", ["-NoProfile", "-Command", steps.join("; ")]);
  }
  if (process.platform === "darwin") {
    for (let i = 0; i < repeat; i++) {
      await run("afplay", ["/System/Library/Sounds/Glass.aiff"]);
      if (i < repeat - 1) await sleep(intervalMs);
    }
    return true;
  }
  const fallbackFile = "/usr/share/sounds/freedesktop/stereo/complete.oga";
  for (let i = 0; i < repeat; i++) {
    // XFCE/GNOME can disable libcanberra event sounds; play the freedesktop theme file directly.
    const played = await run("canberra-gtk-play", ["-i", "complete"]);
    if (!played && existsSync(fallbackFile)) await run("paplay", [fallbackFile]);
    if (i < repeat - 1) await sleep(intervalMs);
  }
  return true;
}

async function notify(config: Config, ctx: ExtensionContext): Promise<string[]> {
  const { title, body, channels } = config;
  const done: string[] = [];

  if (channels.terminal) {
    const seq = process.env.KITTY_WINDOW_ID
      ? `\x1b]99;i=${Date.now()}:d=0;${title}\x1b\\`
      : `\x1b]777;notify;${title};${body}\x07`;
    process.stdout.write(seq);
    done.push("terminal");
  }

  if (channels.bell) {
    const repeat = Math.max(1, Math.trunc(config.bell.repeat));
    for (let i = 0; i < repeat; i++) {
      process.stdout.write("\x07");
      if (i < repeat - 1) await sleep(config.bell.intervalMs);
    }
    done.push("bell");
  }

  if (channels.desktop) {
    done.push(`desktop${(await sendDesktop(title, body)) ? "" : " (failed)"}`);
  }

  if (channels.sound) {
    done.push(`sound${(await playSound(config)) ? "" : " (failed)"}`);
  }

  if (channels.ui && ctx.hasUI) {
    ctx.ui.notify(`${title} · ${body}`, "info");
    done.push("ui");
  }

  return done;
}

function active(config: Config, ctx: ExtensionContext): boolean {
  return config.enabled && (!config.onlyWhenInteractive || ctx.hasUI);
}

function wantsAttention(config: Config, toolName: string): boolean {
  const name = toolName.toLowerCase();
  return config.attentionTools.some((pattern) => pattern && name.includes(pattern.toLowerCase()));
}

export default function (pi: ExtensionAPI) {
  pi.on("agent_settled", async (_event, ctx) => {
    const config = loadConfig();
    if (!config.events.settle || !active(config, ctx)) return;
    void notify(config, ctx);
  });

  pi.on("session_compact", async (_event, ctx) => {
    const config = loadConfig();
    if (!config.events.compact || !active(config, ctx)) return;
    void notify(config, ctx);
  });

  // Fire and forget so an approval/ask prompt is never delayed by the beep.
  pi.on("tool_call", async (event, ctx) => {
    const config = loadConfig();
    if (!config.events.ask || !active(config, ctx)) return;
    if (!wantsAttention(config, event.toolName)) return;
    void notify(config, ctx);
  });

  pi.registerCommand("notify-test", {
    description: "Test completion notification channels",
    handler: async (_args, ctx) => {
      const config = loadConfig();
      const done = await notify(config, ctx);
      const off = toastEnabled() === false;
      const note = config.channels.desktop && off ? "\n系统通知已关闭（ToastEnabled=0），toast 不会显示" : "";
      ctx.ui.notify(`notify: ${done.join(", ") || "all channels disabled"}${note}`, "info");
    },
  });
}
