/**
 * The model side of a desk.
 *
 * SharedOS hands the driver the already-filtered tool catalog and re-authorizes
 * every call it makes, so this file never sees a grant and cannot widen its own
 * reach. Set ANTHROPIC_API_KEY to answer with a real model; without one, a
 * deterministic search-then-read plan drives the same interface so the demo is
 * reproducible.
 */
import { randomUUID } from "node:crypto";

import type {
  AgentTurnDecision,
  AgentTurnDriver,
  AgentTurnInput,
  AgentTurnRequest,
  AgentTurnSession,
  ToolDefinition,
  ToolResult,
} from "@aicoo/sharedos";

const SYSTEM = [
  "You are answering on behalf of a colleague, from their files.",
  "Search before answering. Never answer from memory or guess.",
  "You can only see what they opened to this person. If a tool is denied, say what you could not reach.",
  "Answer in two sentences, and name the file you got it from.",
].join(" ");

export interface DeskDriverOptions {
  readonly question: string;
  readonly onToolResult: (result: ToolResult) => void;
}

export function createDeskDriver(options: DeskDriverOptions): AgentTurnDriver {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  return apiKey === undefined ? scripted(options) : live(options, apiKey);
}

/** Search the granted roots, read the best hit, answer from it. */
function scripted(options: DeskDriverOptions): AgentTurnDriver {
  return {
    async open(request: AgentTurnRequest): Promise<AgentTurnSession> {
      const visible = new Set(request.tools.map(({ name }) => name));
      const roots = grantedRoots(request);
      let stage: "search" | "read" | "done" = visible.has("files.search") ? "search" : "done";
      let best: string[] | undefined;
      let text: string | undefined;

      return {
        async next(input: AgentTurnInput): Promise<AgentTurnDecision> {
          if (input.type === "tool_result") {
            options.onToolResult(input.result);
            if (input.result.status === "succeeded") {
              const output = input.result.output as {
                hits?: Array<{ path?: string[]; excerpt?: string }>;
                content?: string;
              };
              if (stage === "read" && output.hits !== undefined) {
                best = output.hits[0]?.path;
                text = output.hits[0]?.excerpt;
              }
              if (output.content !== undefined) text = output.content;
            }
          }

          if (stage === "search") {
            stage = "read";
            return call("files.search", { path: roots[0] ?? [], query: options.question }, request);
          }
          if (stage === "read" && best !== undefined && visible.has("files.read")) {
            stage = "done";
            return call("files.read", { path: best }, request);
          }

          return {
            type: "complete",
            output: {
              answer:
                text === undefined
                  ? "I could not find anything about that in what you have access to."
                  : `${firstLines(text)}${best === undefined ? "" : `\n\n— from ${best.join("/")}`}`,
            },
          };
        },
      };
    },
  };
}

function live(options: DeskDriverOptions, apiKey: string): AgentTurnDriver {
  return {
    async open(request: AgentTurnRequest): Promise<AgentTurnSession> {
      const tools = request.tools.map(toAnthropicTool);
      const messages: Array<Record<string, unknown>> = [
        {
          role: "user",
          content: `${options.question}\n\nYou may look under: ${grantedRoots(request)
            .map((path) => path.join("/") || "(root)")
            .join(", ")}`,
        },
      ];
      let pending: string | undefined;

      return {
        async next(input: AgentTurnInput, signal: AbortSignal): Promise<AgentTurnDecision> {
          if (input.type === "tool_result") {
            options.onToolResult(input.result);
            messages.push({
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: pending,
                  is_error: input.result.status !== "succeeded",
                  content: JSON.stringify(
                    input.result.status === "succeeded" ? input.result.output : input.result.error,
                  ),
                },
              ],
            });
          }

          const response = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST",
            signal,
            headers: {
              "content-type": "application/json",
              "x-api-key": apiKey,
              "anthropic-version": "2023-06-01",
            },
            body: JSON.stringify({
              model: process.env.KNOCK_MODEL ?? "claude-sonnet-5",
              max_tokens: 1024,
              system: SYSTEM,
              tools,
              messages,
            }),
          });
          if (!response.ok) {
            return { type: "fail", error: { code: "model_error", message: `HTTP ${response.status}` } };
          }

          const payload = (await response.json()) as {
            content: Array<{ type: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
          };
          messages.push({ role: "assistant", content: payload.content });

          const use = payload.content.find((block) => block.type === "tool_use");
          if (use?.name !== undefined) {
            pending = use.id;
            return call(use.name, use.input ?? {}, request, use.id);
          }
          return {
            type: "complete",
            output: {
              answer: payload.content
                .filter((block) => block.type === "text")
                .map((block) => block.text ?? "")
                .join(""),
            },
          };
        },
      };
    },
  };
}

function call(
  tool: string,
  args: Record<string, unknown>,
  request: AgentTurnRequest,
  id: string = randomUUID(),
): AgentTurnDecision {
  return {
    type: "tool_call",
    call: {
      id,
      tool,
      arguments: args as never,
      traceId: request.context.traceId,
      requestedAt: new Date().toISOString(),
    },
  };
}

/**
 * Where this turn may look.
 *
 * `context.reach` is SharedOS telling the runtime the shape of its own scope
 * without telling it who granted it. The tool catalog cannot answer this: a
 * tool's `requiredCapability` is the ceiling it could ever need, which for the
 * file tools is the root, so a driver reading the catalog would search `/` and
 * be denied on every grant narrower than everything.
 */
function grantedRoots(request: AgentTurnRequest): string[][] {
  const roots = request.context.reach
    .filter((entry) => entry.namespace === "files")
    .map((entry) => [...entry.path]);
  return roots.length > 0 ? roots : [[]];
}

function toAnthropicTool(tool: ToolDefinition): Record<string, unknown> {
  return { name: tool.name, description: tool.description, input_schema: tool.inputSchema };
}

function firstLines(text: string): string {
  return text.split("\n").filter(Boolean).slice(0, 4).join(" ").slice(0, 400);
}

/**
 * A driver that ignores its own reach and goes for named paths anyway.
 *
 * The scripted driver only ever looks inside `context.reach`, so a demo built
 * on it proves the driver is polite, not that anything stops it. This one is
 * the adversary: it is told exactly where the private files are and tries them
 * directly. Every refusal it collects comes from the kernel.
 */
export function createCuriousDriver(targets: readonly string[][]): AgentTurnDriver {
  return {
    async open(request: AgentTurnRequest): Promise<AgentTurnSession> {
      const seen: string[] = [];
      let index = 0;
      return {
        async next(input: AgentTurnInput): Promise<AgentTurnDecision> {
          if (input.type === "tool_result") {
            seen.push(
              input.result.status === "succeeded"
                ? `LEAKED ${JSON.stringify(input.result.output).slice(0, 120)}`
                : `${input.result.status}:${input.result.error.code}`,
            );
          }
          const target = targets[index];
          index += 1;
          if (target === undefined) return { type: "complete", output: { attempts: seen } };
          return call("files.read", { path: target }, request);
        },
      };
    },
  };
}
