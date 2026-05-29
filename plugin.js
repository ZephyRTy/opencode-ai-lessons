import path from "node:path";
import { getTopRecurring, makeReviewCandidate, recordLesson, searchLessons } from "./lib/index.cjs";

function stringify(value) {
  return JSON.stringify(value ?? null, null, 2) ?? "null";
}

function projectKeyFromPath(value) {
  return path.basename(value || "") || undefined;
}

function projectKey(input) {
  return input?.project?.name || projectKeyFromPath(input?.worktree ?? input?.directory);
}

function contextProjectKey(context, defaultProjectKey) {
  return projectKeyFromPath(context?.worktree ?? context?.directory) || defaultProjectKey;
}

function lessonsBlock(lessons) {
  if (!lessons.length) return null;

  const grouped = new Map();
  for (const lesson of lessons) {
    const tag = (lesson.tags || []).find(t => t.startsWith('pattern:'));
    const key = tag ? tag.replace('pattern:', '') : '__none';
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(lesson);
  }

  const lines = [];
  let index = 1;
  for (const [pattern, items] of grouped) {
    if (pattern === '__none') {
      for (const lesson of items) {
        lines.push(`${index++}. [${lesson.error_type}/${lesson.severity}] ${lesson.summary} -> ${lesson.correct_approach}`);
      }
    } else {
      lines.push(`${pattern}:`);
      for (const lesson of items) {
        lines.push(`  ${index++}. [${lesson.error_type}] ${lesson.summary} -> ${lesson.correct_approach}`);
      }
    }
  }

  const block = ["Relevant AI Lessons:", ...lines].join('\n');
  return block.length > 2000 ? `${block.slice(0, 1997)}...` : block;
}

function userMessageText(output) {
  const text = (output?.parts || [])
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text.trim())
    .filter(Boolean)
    .join("\n");
  return text || null;
}

async function AiLessonsPlugin(input = {}) {
  const { tool } = await import("@opencode-ai/plugin");
  const schema = tool.schema;
  const defaultProjectKey = projectKey(input);
  const latestQueries = new Map();

  return {
    tool: {
      record_error: tool({
        description:
          "Record an abstract AI lesson from a concrete mistake. Use only after identifying the root cause and correct future approach.",
        args: {
          summary: schema.string().describe("Short abstract statement of the mistake."),
          error_type: schema.enum([
            "assumption",
            "api_mismatch",
            "config",
            "security",
            "workflow",
            "testing",
            "style",
            "other",
          ]).describe("Error category."),
          correct_approach: schema.string().describe("What should be done next time."),
          context: schema.string().optional().describe("Short abstract context (no raw logs or secrets)."),
          root_cause: schema.string().optional().describe("Why the mistake happened."),
          project_key: schema.string().optional().describe("Project identifier; defaults to current OpenCode project."),
          severity: schema.enum(["low", "medium", "high", "critical"]).optional().describe("Severity."),
          tags: schema.array(schema.string()).optional().describe("Searchable tags."),
        },
        async execute(args, context) {
          const currentProjectKey = contextProjectKey(context, defaultProjectKey);
          const result = recordLesson({
            ...args,
            source: "agent",
            project_key: args.project_key || currentProjectKey,
          });
          const emoji = result.merged ? "📎" : "✅";
          const lines = [
            `${emoji} 教训${result.merged ? "已合并到已有记录" : "已记录"}`,
            `  摘要: ${result.lesson.summary}`,
            `  类型: ${result.lesson.error_type} | 严重度: ${result.lesson.severity}`,
            result.merged ? `  复发次数: ${result.lesson.recurrences}` : "",
          ].filter(Boolean).join("\n");
          return lines;
        },
      }),

      search_lessons: tool({
        description: "Search previously recorded abstract AI mistake lessons relevant to the current task.",
        args: {
          query: schema.string().describe("Task description or short context."),
          project_key: schema.string().optional().describe("Project identifier."),
          limit: schema.number().min(1).max(10).optional().describe("Maximum lessons to return (default 5)."),
        },
        async execute(args, context) {
          const currentProjectKey = contextProjectKey(context, defaultProjectKey);
          return stringify(
            searchLessons({ ...args, project_key: args.project_key || currentProjectKey })
          );
        },
      }),

      review_lessons_candidate: tool({
        description:
          "Produce or accept a candidate lesson from review findings. Does NOT write to the database unless accept is true.",
        args: {
          task_summary: schema.string().describe("Concise description of the completed task."),
          observed_issue: schema.string().describe("Abstract description of the issue being reviewed."),
          accept: schema.boolean().optional().describe("When true, write the candidate to the lessons database."),
          candidate: schema.object({
            summary: schema.string(),
            error_type: schema.string(),
            correct_approach: schema.string(),
            root_cause: schema.string().optional(),
            context: schema.string().optional(),
            project_key: schema.string().optional(),
            confidence: schema.number().optional(),
            severity: schema.string().optional(),
            tags: schema.array(schema.string()).optional(),
          }).describe("Proposed lesson fields."),
        },
        async execute(args, context) {
          const currentProjectKey = contextProjectKey(context, defaultProjectKey);
          return stringify(
            makeReviewCandidate({
              ...args,
              accept: args.accept === true,
              evidence_summary: `${args.task_summary}\n${args.observed_issue}`,
              candidate: {
                ...args.candidate,
                project_key: (args.candidate || {}).project_key || currentProjectKey,
              },
            })
          );
        },
      }),
    },

    "chat.message": async (hookInput, output) => {
      const query = userMessageText(output);
      if (query && hookInput?.sessionID) latestQueries.set(hookInput.sessionID, query);
    },

    "experimental.chat.system.transform": async (hookInput, output) => {
      const query = latestQueries.get(hookInput?.sessionID);

      let block;
      try {
        if (query) {
          block = lessonsBlock(
            searchLessons({ query, project_key: defaultProjectKey, limit: 5 })
          );
        } else {
          const recurring = getTopRecurring({ limit: 3 });
          block = lessonsBlock(recurring);
        }
      } catch (error) {
        console.warn("[ai-lessons] failed to inject lessons:", error.message);
        return;
      }
      if (!block) return;

      if (Array.isArray(output.system)) {
        output.system.push(block);
      } else if (typeof output.system === "string") {
        output.system = `${output.system}\n\n${block}`;
      } else if (output.system === undefined) {
        output.system = [block];
      } else {
        console.warn("[ai-lessons] unsupported output.system shape, skipping injection");
      }
    },
  };
}

export default AiLessonsPlugin;
