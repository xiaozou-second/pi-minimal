# pi-minimal

A minimal [pi](https://pi.dev) setup: **stock `bash` plus a 24-line `img` helper, a tiny
system prompt**. Prompt overhead drops from ~1.5k to ~380 tokens per request (measured with
an empty project and the same model).

`img` reuses pi's `read` pipeline and returns the picture only when the path is an image, so
vision-capable models can still look at screenshots without a general read tool.

## Files

| Path | Purpose |
| --- | --- |
| `settings.json` | `defaultTools: ["bash", "img"]` — nothing else is enabled |
| `extensions/zz-use-bash-only.ts` | Replaces the system prompt with `use bash to do everything.` plus addendum, `AGENTS.md` files, skills list and cwd |
| `extensions/tools.ts` | The `img` tool: images through pi's read pipeline, a one-line note for anything else |
| `extensions/web.ts` | One `web` tool: search or fetch a URL (keyless Exa MCP, Bing RSS fallback); `PI_WEB_EXA_URL` / `PI_WEB_SEARCH_URL` override the endpoints |
| `extensions/plan-mode/` | Read-only plan mode (`/plan`, Ctrl+Alt+P) with a bash allowlist |
| `extensions/subagent/` | Opt-in `subagent` tool (`/sub`, `/subagent`); stays out of requests until invoked |
| `extensions/notify.ts` + `notify.json` | Settle/ask cues: blinking footer, taskbar flash, terminal, desktop, bell or sound; `/notify-test` |
| `extensions/done-line.ts` | Elapsed-time line printed when a reply finishes |
| `agents/` | Subagent personas (planner, reviewer, scout, worker), all restricted to `bash` |
| `bin/pi-mini` | Launcher: `pi --tools bash,img "$@"` |

## Install

Requires pi >= 1.9.1.

```sh
git clone https://github.com/xiaozou-second/pi-minimal
cd pi-minimal
mkdir -p ~/.pi/agent
cp -r extensions bin agents settings.json ~/.pi/agent/   # merge, don't overwrite other settings
```

`agents/` is only needed for the subagent tool; skills, prompts and themes are not included.

Then start pi (or `~/.pi/agent/bin/pi-mini`). Restart any running session — extensions load at startup.

## Notes

- `bash` is pi's built-in tool: transport, paths and limits are whatever pi already does.
- `img` needs a model with image input. Without one it returns a short note instead.
- Nothing here reads your config: no provider/model selection, no theme, no notifications.
  Add your own `settings.json` keys on top after copying.
- `notify.json` picks the channels. On by default: the footer blink (`status`), the Windows
  taskbar flash (`taskbar`) and the sound; terminal, desktop, bell and `ui` stay off.
  The sound plays `C:\Windows\Media\Windows Notify System Generic.wav` on Windows —
  `[console]::beep` is silent under ConPTY.
- Notifications on Linux use `notify-send` / `canberra-gtk-play` / `paplay`.
- `subagent` spawns `pi` with the agent's tool allowlist, so the bundled personas use `bash`.

## License

MIT — see [LICENSE](LICENSE).

## Uninstall

Delete `extensions/`, `bin/pi-mini*` and the `defaultTools` key from `settings.json`.
