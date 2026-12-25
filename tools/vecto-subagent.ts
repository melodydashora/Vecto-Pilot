#!/usr/bin/env npx tsx
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import OpenAI from "openai";
import { zodTextFormat } from "openai/helpers/zod";
import { z } from "zod";

if (!process.env.OPENAI_API_KEY) {
  console.error(JSON.stringify({ error: "Missing OPENAI_API_KEY in Replit Secrets." }));
  process.exit(1);
}

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const SubagentReportSchema = z.object({
  diagnosis: z.string(),
  antiPatternsCaught: z.array(z.string()),
  recommendedChanges: z.array(
    z.object({
      filePath: z.string(),
      rationale: z.string(),
      fullUpdatedCode: z.string().nullable(),
    })
  ),
  verificationSteps: z.array(z.string()),
});

type AgentRole = "ui-guru" | "dedupe-code" | "event-dedupe" | "prompt-architect";

const ROLE_INSTRUCTIONS: Record<AgentRole, string> = {
  "ui-guru": `You are Vecto-Pilot's Principal React & UI Architect.
- Ban derived state in useEffect; compute during render or in event handlers.
- Enforce semantic HTML (button, dialog, native form labels), focus-visible keyboard rings, and 375px mobile responsiveness.
- Every async UI must explicitly handle loading, empty, and error states.
- Only import libraries verified in package.json.`,

  "dedupe-code": `You are Vecto-Pilot's Code Deduplication & Refactoring Specialist.
- Analyze the jscpd clone report alongside the target source files.
- Do NOT blindly merge coincidental duplicates. Only extract shared hooks or helpers when blocks share the same domain reason to change. Never merge distinct UI layouts into a bloated wrapper full of boolean flags.`,

  "event-dedupe": `You are Vecto-Pilot's Distributed Systems & Event Deduplication Specialist.
- Never rely on in-memory JS Sets or Maps for production event deduplication across restarts or workers.
- Require deterministic idempotency keys (provider event_id or canonical SHA-256 payload + time-bucket hash).
- Enforce atomic persistence guards: Postgres UNIQUE constraints with ON CONFLICT DO NOTHING, or Redis SET key NX EX.
- Account for race conditions when identical webhooks or events arrive milliseconds apart.`,

  "prompt-architect": `You are Vecto-Pilot's Prompt & Eval Engineer.
- Replace vague persona fluff with explicit decision boundaries and failure-mode rules.
- Place static instructions at the top for prompt caching and clearly delimited dynamic variables at the bottom.
- Lock outputs into strict Zod / JSON schemas rather than describing formatting in prose.
- Provide 3 adversarial edge-case inputs designed to break the prompt.`,
};

function readSafe(filePath: string): string {
  const resolved = path.resolve(process.cwd(), filePath);
  if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) return "";
  return fs.readFileSync(resolved, "utf-8");
}

function collectSensorEvidence(role: AgentRole): string {
  if (role === "dedupe-code") {
    try {
      const scanDir = fs.existsSync(path.resolve(process.cwd(), "src")) ? "./src" : ".";
      execSync(
        `npx jscpd ${scanDir} --ignore "**/node_modules/**,**/.git/**,**/dist/**" --min-lines 6 --min-tokens 45 --reporters json --output /tmp/vecto-cpd --silent`,
        { stdio: "pipe" }
      );
      const report = readSafe("/tmp/vecto-cpd/jscpd-report.json");
      return `--- JSCPD CLONE SCANNER OUTPUT ---\n${report.slice(0, 25000)}`;
    } catch (err: any) {
      return `jscpd scanner note: ${err.message}`;
    }
  }

  if (role === "ui-guru") {
    return ["package.json", "tsconfig.json", "tailwind.config.ts", "components.json", "src/index.css"]
      .map((f) => {
        const content = readSafe(f);
        return content ? `--- ${f} ---\n${content}` : "";
      })
      .filter(Boolean)
      .join("\n\n");
  }

  return `--- package.json ---\n${readSafe("package.json")}`;
}

async function main() {
  const [, , roleArg, taskArg, filesArg = ""] = process.argv;
  const role = roleArg as AgentRole;

  if (!ROLE_INSTRUCTIONS[role] || !taskArg) {
    console.error(
      JSON.stringify({
        error:
          'Usage: npm run subagent -- <ui-guru|dedupe-code|event-dedupe|prompt-architect> "<task>" "file1.ts,file2.tsx"',
      })
    );
    process.exit(1);
  }

  const sensorEvidence = collectSensorEvidence(role);
  const targetFiles = filesArg
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean)
    .map((f) => `--- FILE: ${f} ---\n${readSafe(f) || "(New or missing file)"}`)
    .join("\n\n");

  const model = process.env.VECTO_SUBAGENT_MODEL || "gpt-5-mini";

  const response = await openai.responses.parse({
    model,
    instructions: ROLE_INSTRUCTIONS[role],
    input: `ORCHESTRATOR TASK:\n${taskArg}\n\nSENSOR EVIDENCE:\n${sensorEvidence}\n\nTARGET FILES:\n${targetFiles}`,
    text: {
      format: zodTextFormat(SubagentReportSchema, "vecto_subagent_report"),
    },
  });

  console.log(JSON.stringify(response.output_parsed, null, 2));
}

main().catch((err) => {
  console.error(JSON.stringify({ error: err.message }));
  process.exit(1);
});
