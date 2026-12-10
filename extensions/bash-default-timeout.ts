import { isToolCallEventType, type ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Default cap for shell tools; 0 disables the cap.
const DEFAULT_TIMEOUT_S = Number(process.env.PI_BASH_DEFAULT_TIMEOUT ?? 600) || 0;
const SHELL_TOOLS = ["bash", "powershell"];

export default function (pi: ExtensionAPI) {
  if (DEFAULT_TIMEOUT_S <= 0) return;

  pi.on("tool_call", (event) => {
    if (!SHELL_TOOLS.includes(event.toolName)) return;
    const input = event.input as { timeout?: number };
    if (input.timeout === undefined) input.timeout = DEFAULT_TIMEOUT_S;
  });

  pi.on("before_agent_start", (event) => {
    const guidelines = event.systemPromptOptions.toolGuidelines;
    for (const name of SHELL_TOOLS) {
      if (!guidelines[name]) continue;
      guidelines[name] = [
        ...guidelines[name],
        `Omitting timeout applies a ${DEFAULT_TIMEOUT_S}s cap; pass a larger timeout for long builds or servers.`,
      ];
    }
  });
}
