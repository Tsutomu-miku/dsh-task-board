# DSH Task Board

The original DSH entry continues to use DSH sessions and the existing Codex runner. Loom can install this repository root from `https://github.com/Tsutomu-miku/dsh-task-board`. The Loom adapter uses its own SQLite database and the same board and Codex runner. The shipped ESM and stylesheet let Loom install directly from Git.

Loom runs DSH with the local headless profile in read-only mode. Configure the provider credentials through DSH. An optional Loom `dshModels` list exposes model and provider pairs already configured in that profile. DSH-native session jumps and MCP task delegation remain available through the DSH host.

Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run build` when changing the adapter. Commit the rebuilt Loom bundle and stylesheet for Git installations.
