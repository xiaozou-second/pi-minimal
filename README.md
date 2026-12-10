# pi-minimal

A minimal [pi](https://pi.dev) setup: **one tool (`bash`), a tiny system prompt**.
Prompt overhead drops from ~1.5k to ~380 tokens per request (measured with an empty
project and the same model).

Everything the shell prints is returned as-is; if stdout is an image (PNG/JPEG/GIF/WEBP/BMP),
the tool returns it as an image for vision-capable models.

## Files

| Path | Purpose |
| --- | --- |
| `settings.json` | `defaultTools: ["bash"]` — only the bash tool is enabled |
| `extensions/zz-use-bash-only.ts` | Replaces the system prompt with `use bash to do everything.` plus addendum, `AGENTS.md` files, skills list and cwd |
| `extensions/bash.ts` | Single `bash` tool: argv/stdin/env transport, 50 MB stdout cap, image stdout, optional `timeout` (seconds) |
| `extensions/bash-default-timeout.ts` | Applies a 600 s default timeout when the call omits one (`PI_BASH_DEFAULT_TIMEOUT`, `0` disables) |
| `bin/pi-mini` | Launcher: `pi --tools bash "$@"` |

## Install

Requires pi >= 1.9.0.

```sh
git clone https://github.com/xiaozou-second/pi-minimal
cd pi-minimal
mkdir -p ~/.pi/agent
cp -r extensions bin settings.json ~/.pi/agent/   # merge, don't overwrite other settings
```

Then start pi (or `~/.pi/agent/bin/pi-mini`). Restart any running session — extensions load at startup.

## Notes

- The image path needs a model with image input. Without one the tool returns a short note instead.
- `bash.ts` picks the transport from pi's `getShellConfig()`, so Git Bash on Windows (`env`),
  older WSL (`stdin`) and plain POSIX bash (`argv`) all work.
- Nothing here reads your config: no provider/model selection, no theme, no notifications.
  Add your own `settings.json` keys on top after copying.
- Long commands: pass `timeout` (seconds) to override the 600 s cap.

## Uninstall

Delete the three files under `extensions/`, `bin/pi-mini*` and the `defaultTools` key from
`settings.json`.
