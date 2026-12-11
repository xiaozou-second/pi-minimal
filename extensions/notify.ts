import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

type Channels = { terminal: boolean; desktop: boolean; bell: boolean; sound: boolean; ui: boolean; status: boolean; taskbar: boolean };

const DEFAULT_CONFIG = {
  enabled: true,
  onlyWhenInteractive: true,
  title: "π",
  body: "",
  channels: { terminal: false, desktop: false, bell: true, sound: false, ui: false, status: true, taskbar: true } as Channels,
  bell: { repeat: 3, intervalMs: 250 },
  sound: { repeat: 3, intervalMs: 140 },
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
  const { intervalMs } = config.sound;
  const repeat = Math.max(1, Math.trunc(config.sound.repeat));
  if (process.platform === "win32") {
    // [console]::beep is silent under ConPTY and when the console is detached, so play a media file.
    const wav = "'C:\\Windows\\Media\\Windows Notify System Generic.wav'";
    let played = true;
    for (let i = 0; i < repeat; i++) {
      played = (await run("powershell.exe", ["-NoProfile", "-Command", `(New-Object Media.SoundPlayer ${wav}).PlaySync()`])) && played;
      if (i < repeat - 1) await sleep(intervalMs);
    }
    return played;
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

const STATUS_KEY = "notify-waiting";
const BLINK_MS = 600;
/** One helper launch per burst; a prompt and a settle never double-flash. */
const FLASH_COOLDOWN_MS = 2_000;

let blinkTimer: ReturnType<typeof setInterval> | undefined;
let lastFlashAt = 0;

/** Stop the blinking footer and drop its row. */
function stopWaiting(ctx?: ExtensionContext): void {
  if (blinkTimer === undefined) return;
  clearInterval(blinkTimer);
  blinkTimer = undefined;
  try {
    ctx?.ui.setStatus(STATUS_KEY, undefined);
  } catch {
    // A shut-down session no longer owns a footer.
  }
}

/** Blink "waiting for your reply" in the footer until the next user input. */
function startWaiting(ctx: ExtensionContext): void {
  if (!ctx.hasUI) return;
  stopWaiting(ctx);
  const label = ctx.ui.theme.fg("error", "🔔 waiting for you");
  let lit = true;
  const draw = (): void => {
    try {
      ctx.ui.setStatus(STATUS_KEY, lit ? label : "");
    } catch {
      stopWaiting();
      return;
    }
    lit = !lit;
  };
  draw();
  blinkTimer = setInterval(draw, BLINK_MS);
  (blinkTimer as { unref?: () => void }).unref?.();
}

/** PowerShell that flashes the first ancestor window: the terminal in a TUI run. */
function flashCommand(): string {
  return `$ErrorActionPreference = 'SilentlyContinue'
Add-Type -Namespace PiNotify -Name Window -MemberDefinition '[StructLayout(LayoutKind.Sequential)] public struct FLASHWINFO { public uint cbSize; public IntPtr hwnd; public uint dwFlags; public uint uCount; public uint dwTimeout; } [DllImport("user32.dll")] public static extern bool FlashWindowEx(ref FLASHWINFO pfwi);'
$cursor = ${process.pid}
$handle = [IntPtr]::Zero
for ($hop = 0; $hop -lt 8 -and $cursor -gt 0 -and $handle -eq [IntPtr]::Zero; $hop++) {
  $process = Get-Process -Id $cursor
  if ($null -eq $process) { break }
  if ($process.MainWindowHandle -ne 0) { $handle = $process.MainWindowHandle; break }
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$cursor"
  $cursor = if ($null -eq $parent) { 0 } else { [int]$parent.ParentProcessId }
}
if ($handle -eq [IntPtr]::Zero) { exit 0 }
$info = New-Object 'PiNotify.Window+FLASHWINFO'
$info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf([type]'PiNotify.Window+FLASHWINFO')
$info.hwnd = $handle
$info.dwFlags = [uint32]3
$info.uCount = [uint32]3
$info.dwTimeout = [uint32]0
[void][PiNotify.Window]::FlashWindowEx([ref]$info)
exit 0`;
}

/** Blink the terminal's taskbar button so other applications show the alert. */
function flashTaskbar(): void {
  if (process.platform !== "win32") return;
  const now = Date.now();
  if (now - lastFlashAt < FLASH_COOLDOWN_MS) return;
  lastFlashAt = now;
  try {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", flashCommand()], {
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    });
    child.unref();
  } catch {
    // A machine that blocks the helper keeps the chime and the footer blink.
  }
}

async function notify(config: Config, ctx: ExtensionContext): Promise<string[]> {
  const { title, body, channels } = config;
  const done: string[] = [];

  // The visible cues go first: the chime below waits on a helper process.
  if (channels.status) {
    startWaiting(ctx);
    done.push("status");
  }

  if (channels.taskbar) {
    flashTaskbar();
    done.push("taskbar");
  }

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

  // Any user message is the acknowledgement; a new run clears a stale blink too.
  pi.on("input", async (_event, ctx) => {
    stopWaiting(ctx);
  });

  pi.on("agent_start", async (_event, ctx) => {
    stopWaiting(ctx);
  });

  // An answered prompt resumes the run, so its blink must not outlive the dialog.
  pi.on("tool_result", async (_event, ctx) => {
    stopWaiting(ctx);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    stopWaiting(ctx);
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
