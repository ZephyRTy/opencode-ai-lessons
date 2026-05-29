# opencode-ai-lessons

OpenCode plugin for collecting abstract AI mistake lessons and retrieving relevant ones for future tasks. Acts as an AI "mistake notebook" — agents record errors they make, and those lessons are automatically injected into future conversations to prevent repeats.

## Install

Add to `opencode.json`:

```json
{
  "plugin": ["opencode-ai-lessons@git+https://github.com/maxtyyang/ai-lessons.git"]
}
```

Or load locally:

```json
{
  "plugin": ["./path/to/ai-lessons/plugin.js"]
}
```

## Tools

| Tool | Purpose |
|------|---------|
| `search_lessons` | Retrieve relevant lessons for the current task |
| `record_error` | Record a lesson when the agent identifies a mistake |
| `review_lessons_candidate` | Produce candidate lessons from review findings |

## CLI

```bash
ai-lessons list [limit]        # List recent lessons
ai-lessons search <query>      # Search lessons
ai-lessons show <id>           # Show one lesson
ai-lessons stats               # Show statistics + effectiveness ranking
ai-lessons mark <id> [scope]   # Mark as mastered
```

## Storage

Lessons are stored in a global SQLite database at `~/.config/ai-lessons/lessons.db`. No secrets, raw logs, or identifiable data are stored — only abstract lesson descriptions.

## License

MIT
