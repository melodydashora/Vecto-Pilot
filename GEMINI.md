# Vecto-Pilot Workspace Context

## Sub-Agent CLI
Vecto-Pilot uses a unified OpenAI-backed specialist CLI at `tools/vecto-subagent.ts`.
Run specialists via:
- `npm run subagent -- ui-guru "<task>" "path/to/Component.tsx"`
- `npm run subagent -- dedupe-code "<task>" "path/to/fileA.ts,path/to/fileB.ts"`
- `npm run subagent -- event-dedupe "<task>" "path/to/webhookHandler.ts"`
- `npm run subagent -- prompt-architect "<task>" "path/to/prompts.ts"`

## Guardrails
- Do not let `dedupe-code` merge distinct React layout components unless stateful business logic is duplicated.
- Verify TypeScript changes with `npx tsc --noEmit`.
