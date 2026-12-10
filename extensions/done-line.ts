import { Text } from "@earendil-works/pi-tui";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type DoneLine = { text: string };

const pad2 = (n: number): string => String(n).padStart(2, "0");

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (hours) return `${hours}h${minutes}m`;
  if (minutes) return `${minutes}m${pad2(seconds)}s`;
  return `${seconds}s`;
}

export default function (pi: ExtensionAPI) {
  // Whole run (agent_start → agent_settled), not a single model turn.
  let startedAt: number | null = null;

  pi.registerEntryRenderer<DoneLine>("done-line", (entry, _options, theme) => {
    const text = typeof entry.data?.text === "string" ? entry.data.text : "";
    return new Text(theme.fg("dim", text), 0, 0);
  });

  pi.on("agent_start", async () => {
    if (startedAt === null) startedAt = Date.now();
  });

  pi.on("agent_settled", async () => {
    if (startedAt === null) return;
    const now = new Date();
    const text = `✓ ${formatElapsed(Date.now() - startedAt)} · done ${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    startedAt = null;
    pi.appendEntry("done-line", { text } satisfies DoneLine);
  });
}
