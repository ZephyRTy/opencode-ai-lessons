#!/usr/bin/env -S node --no-warnings

const {
  getLesson,
  getStats,
  listLessons,
  markLesson,
  recordLesson,
  searchLessons,
} = require('../lib/index.cjs');

function usage() {
  return [
    'Usage: ai-lessons <command> [args]',
    '',
    'Commands:',
    '  list [limit]',
    '  search <query>',
    '  show <id>',
    '  stats',
    '  mark <id> [project|global] [project_key]',
    "  record '{...json...}'",
  ].join('\n');
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function requireArg(value, message) {
  if (!value) throw new Error(message);
  return value;
}

function parseJson(value) {
  try {
    return JSON.parse(value);
  } catch (error) {
    throw new Error(`invalid JSON: ${error.message}`);
  }
}

function run(argv) {
  const [command, ...args] = argv;

  if (!command) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }

  switch (command) {
    case 'list': {
      printJson(listLessons({ limit: args[0] }));
      return 0;
    }
    case 'search': {
      const query = requireArg(args.join(' ').trim(), 'query is required');
      printJson(searchLessons({ query }));
      return 0;
    }
    case 'show': {
      const id = requireArg(args[0], 'id is required');
      const lesson = getLesson(id);
      if (!lesson) {
        process.stderr.write('lesson not found\n');
        return 1;
      }
      printJson(lesson);
      return 0;
    }
    case 'stats': {
      printJson(getStats());
      return 0;
    }
    case 'mark': {
      const id = requireArg(args[0], 'id is required');
      const scope = args[1] || 'project';
      const projectKey = args[2];
      if (scope !== 'project' && scope !== 'global') {
        process.stderr.write('scope must be project or global\n');
        return 1;
      }
      const lesson = markLesson(id, { scope, project_key: projectKey });
      if (!lesson) {
        process.stderr.write('lesson not found\n');
        return 1;
      }
      printJson(lesson);
      return 0;
    }
    case 'record': {
      const input = parseJson(requireArg(args[0], 'lesson JSON is required'));
      printJson(recordLesson({ ...input, source: 'manual' }));
      return 0;
    }
    default:
      process.stderr.write(`${usage()}\n`);
      return 1;
  }
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
