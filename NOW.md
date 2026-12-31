# NOW — komacut-studio

Index: Manga-storytelling video editor (page images + narration + voice-over → rendered mp4).

Status: Pulled 2026-12-25 from `Daniel-Osman/KomaCut-Studio` (the old `danielos690/KomaCut-Studio` link is the same repo, transferred/renamed — identical HEAD). HEAD `4ed4864` on `main`, 69 tracked files, clone clean apart from this scaffold. Split approved 2026-12-25; scaffold files (`.gitattributes`, `NOW.md`, `README.md`, `AGENTS.md`) added 2026-12-25, uncommitted. TypeScript/React 19/Vite/Express tool with three surfaces — web UI, headless CLI (`cli.ts`), MCP stdio (`mcp-server.ts`) — sharing `src/utils/`.

Next: NOT done (deferred, in order): seeded Berserk MP3/part-data keep-vs-extract decision; LICENSE decision; package rename off `react-example`; Bersker-side CLI wrapper + one-part vol02 proof render; Bersker-side pin recording (Helm routing separately). Promote incubator→active only when sustained building starts.

Verified: 2026-12-25 — remote/HEAD/branch/clean status/size (69 tracked files, pack 23.58 MiB) inspected in the clone; `package.json` parses; `bun test src/utils/parsers.test.ts` → 6 pass, 0 fail. Known gap, not fixed here: `package.json` has no `test` script (tests are `node:test`-style files run ad hoc).

## Update import — 2026-12-25

Zip update `remix-komacut-studio-dec-25-2026-12-57-55-am.zip` (SHA-256 `e067734f9c17ffedbfaae05df67b6e85e4742d82f63af0e830d46e32447f3e8e`) imported 2026-12-25 on top of `4ed4864` as uncommitted working-tree changes, pending Daniel's commit call: 1 file added, 8 modified, 0 deleted; the zip's own `README.md` collided with this scaffold and was not taken (ours kept). The Bersker rendered-with pin stays `4ed4864` — that pin describes what rendered vol01, not this pending import.
