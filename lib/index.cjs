const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  const { Database } = require('bun:sqlite');
  DatabaseSync = class {
    constructor(dbPath) {
      this._db = new Database(dbPath);
    }
    exec(sql) {
      this._db.exec(sql);
    }
    prepare(sql) {
      const stmt = this._db.prepare(sql);
      return {
        run(...params) { return stmt.run(...params); },
        get(...params) { return stmt.get(...params); },
        all(...params) { return stmt.all(...params); },
      };
    }
    close() {
      this._db.close();
    }
  };
}

const LESSONS_DIR = path.join(os.homedir(), '.config', 'ai-lessons');
const LESSONS_DB = path.join(LESSONS_DIR, 'lessons.db');

const ERROR_TYPES = new Set([
  'assumption',
  'api_mismatch',
  'config',
  'security',
  'workflow',
  'testing',
  'style',
  'other',
]);
const SEVERITIES = new Set(['low', 'medium', 'high', 'critical']);
const SOURCES = new Set(['agent', 'manual', 'review_candidate', 'imported']);

function nowIso() {
  return new Date().toISOString();
}

function normalizeErrorType(value) {
  return ERROR_TYPES.has(value) ? value : 'other';
}

function normalizeSeverity(value) {
  return SEVERITIES.has(value) ? value : 'medium';
}

function normalizeSource(value) {
  return SOURCES.has(value) ? value : 'agent';
}

function cleanText(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text.length ? text : null;
}

function redactSensitiveText(value) {
  const text = cleanText(value);
  if (!text) return null;

  return text
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/\b(Authorization\s*:\s*)?Bearer\s+[^\s,;]+/gi, (match, prefix = '') => `${prefix}Bearer [REDACTED_SECRET]`)
    .replace(/(['"]?\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|secret|token)\b['"]?\s*[:=]\s*)['"]?[^'"\s,;}]+['"]?/gi, '$1[REDACTED_SECRET]')
    .replace(/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_SECRET]')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED_SECRET]')
    .replace(/\b(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}\b/g, '[REDACTED_SECRET]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/(?:\+?\d[\s.-]?){10,}\d/g, '[REDACTED_PHONE]')
    .trim() || null;
}

function normalizeProjectKey(value) {
  const text = redactSensitiveText(value);
  if (!text) return null;
  const normalized = text.replace(/\\/g, '/').replace(/^~\//, '');
  if (path.isAbsolute(normalized) || /^[A-Za-z]:\//.test(normalized)) {
    return path.basename(normalized) || null;
  }
  return normalized.replace(/^\/+/, '').slice(0, 120) || null;
}

function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  return [...new Set(tags.map(redactSensitiveText).filter(Boolean))].slice(0, 20);
}

function parseTags(tags) {
  if (!tags) return [];
  try {
    const parsed = JSON.parse(tags);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function tokenize(text) {
  const str = String(text || '').toLowerCase();
  const cleaned = str.replace(/\s+/g, '');
  const tokens = [];

  const words = str.match(/[a-z0-9_]+/g) || [];
  for (const w of words) {
    if (w.length > 2) tokens.push(w);
  }

  for (let i = 0; i < cleaned.length - 1; i++) {
    tokens.push(cleaned.slice(i, i + 2));
  }

  return tokens;
}

function similarity(a, b) {
  const left = new Set(tokenize(a));
  const right = new Set(tokenize(b));
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const token of left) {
    if (right.has(token)) overlap += 1;
  }
  return overlap / (left.size + right.size - overlap);
}

function rowToLesson(row) {
  if (!row) return null;
  return {
    ...row,
    tags: parseTags(row.tags),
  };
}

function openLessonsDb(options = {}) {
  const dbPath = options.dbPath || LESSONS_DB;
  const isNewDb = !fs.existsSync(dbPath);
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000');
  if (isNewDb) db.exec('PRAGMA journal_mode=WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const migration = db.prepare('SELECT version FROM schema_migrations WHERE version = 1').get();
  if (!migration) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS lessons (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seen_at TEXT,
        summary TEXT NOT NULL,
        error_type TEXT NOT NULL,
        context TEXT,
        root_cause TEXT,
        correct_approach TEXT NOT NULL,
        project_key TEXT,
        severity TEXT NOT NULL DEFAULT 'medium',
        recurrences INTEGER NOT NULL DEFAULT 1,
        tags TEXT,
        source TEXT NOT NULL,
        confidence REAL,
        mastered_scope TEXT,
        mastered_project_key TEXT,
        mastered_at TEXT,
        archived_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_lessons_project_key ON lessons(project_key);
      CREATE INDEX IF NOT EXISTS idx_lessons_error_type ON lessons(error_type);
      CREATE INDEX IF NOT EXISTS idx_lessons_archived_at ON lessons(archived_at);
      CREATE INDEX IF NOT EXISTS idx_lessons_last_seen_at ON lessons(last_seen_at);
    `);
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(1, nowIso());
  }

  const migration2 = db.prepare('SELECT version FROM schema_migrations WHERE version = 2').get();
  if (!migration2) {
    const columns = db.prepare('PRAGMA table_info(lessons)').all().map((column) => column.name);
    if (!columns.includes('mastered_project_key')) {
      db.exec('ALTER TABLE lessons ADD COLUMN mastered_project_key TEXT');
    }
    db.exec('CREATE INDEX IF NOT EXISTS idx_lessons_mastered_project_key ON lessons(mastered_project_key);');
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(2, nowIso());
  }

  const migration3 = db.prepare('SELECT version FROM schema_migrations WHERE version = 3').get();
  if (!migration3) {
    const ftsExists = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='lessons_fts'").get();
    if (!ftsExists) {
      db.exec(`
        CREATE VIRTUAL TABLE lessons_fts USING fts5(
          summary, context, root_cause, correct_approach, tags,
          content=lessons, content_rowid=rowid,
          tokenize='unicode61'
        );

        CREATE TRIGGER lessons_fts_ai AFTER INSERT ON lessons BEGIN
          INSERT INTO lessons_fts(rowid) VALUES (new.rowid);
        END;

        CREATE TRIGGER lessons_fts_ad AFTER DELETE ON lessons BEGIN
          INSERT INTO lessons_fts(lessons_fts, rowid) VALUES ('delete', old.rowid);
        END;

        CREATE TRIGGER lessons_fts_au AFTER UPDATE ON lessons BEGIN
          INSERT INTO lessons_fts(lessons_fts, rowid) VALUES ('delete', old.rowid);
          INSERT INTO lessons_fts(rowid) VALUES (new.rowid);
        END;

        INSERT INTO lessons_fts(rowid) SELECT rowid FROM lessons;
      `);
    }
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(3, nowIso());
  }

  const migration4 = db.prepare('SELECT version FROM schema_migrations WHERE version = 4').get();
  if (!migration4) {
    const columns = db.prepare('PRAGMA table_info(lessons)').all().map((c) => c.name);
    if (!columns.includes('shown_count')) {
      db.exec('ALTER TABLE lessons ADD COLUMN shown_count INTEGER NOT NULL DEFAULT 0');
    }
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(4, nowIso());
  }

  return db;
}

function withDb(options, fn) {
  if (options.db) return fn(options.db);
  const db = openLessonsDb(options);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function normalizeLessonInput(input) {
  const summary = redactSensitiveText(input.summary);
  const errorType = normalizeErrorType(input.error_type);
  const correctApproach = redactSensitiveText(input.correct_approach);

  if (!summary) throw new Error('summary is required');
  if (!cleanText(input.error_type)) throw new Error('error_type is required');
  if (!correctApproach) throw new Error('correct_approach is required');

  const lesson = {
    summary,
    error_type: errorType,
    context: redactSensitiveText(input.context),
    root_cause: redactSensitiveText(input.root_cause),
    correct_approach: correctApproach,
    project_key: normalizeProjectKey(input.project_key),
    severity: normalizeSeverity(input.severity),
    tags: normalizeTags(input.tags),
    source: normalizeSource(input.source),
    confidence: Number.isFinite(input.confidence) ? input.confidence : null,
  };

  return lesson;
}

function findDuplicate(db, lesson) {
  const rows = lesson.project_key
    ? db
        .prepare(`
          SELECT * FROM lessons
          WHERE archived_at IS NULL
            AND error_type = ?
            AND project_key = ?
        `)
        .all(lesson.error_type, lesson.project_key)
    : db
        .prepare(`
          SELECT * FROM lessons
          WHERE archived_at IS NULL
            AND error_type = ?
            AND project_key IS NULL
        `)
        .all(lesson.error_type);

  const needle = `${lesson.summary} ${lesson.correct_approach}`;
  let best = null;
  let bestScore = 0;
  for (const row of rows) {
    const score = similarity(needle, `${row.summary} ${row.correct_approach}`);
    if (score > bestScore) {
      best = row;
      bestScore = score;
    }
  }
  return bestScore >= 0.7 ? best : null;
}

function recordLesson(input, options = {}) {
  const lesson = normalizeLessonInput(input || {});

  return withDb(options, (db) => {
    let committed = false;
    db.exec('BEGIN IMMEDIATE');
    try {
      const duplicate = findDuplicate(db, lesson);
      const timestamp = nowIso();

      if (duplicate) {
        const existingConfidence = duplicate.confidence ?? 0;
        const newConfidence = lesson.confidence ?? 0;
        const useNewCore =
          newConfidence > existingConfidence &&
          lesson.summary.length + lesson.correct_approach.length >
            duplicate.summary.length + duplicate.correct_approach.length;

        db.prepare(`
          UPDATE lessons
          SET updated_at = ?,
              last_seen_at = ?,
              recurrences = recurrences + 1,
              summary = ?,
              correct_approach = ?,
              context = COALESCE(?, context),
              root_cause = COALESCE(?, root_cause),
              severity = ?,
              tags = ?,
              confidence = COALESCE(?, confidence)
          WHERE id = ?
        `).run(
          timestamp,
          timestamp,
          useNewCore ? lesson.summary : duplicate.summary,
          useNewCore ? lesson.correct_approach : duplicate.correct_approach,
          lesson.context,
          lesson.root_cause,
          lesson.severity,
          JSON.stringify([...new Set([...parseTags(duplicate.tags), ...lesson.tags])]),
          lesson.confidence,
          duplicate.id,
        );

        db.exec('COMMIT');
        committed = true;
        return { id: duplicate.id, lesson: getLesson(duplicate.id, { db }), merged: true };
      }

      const id = crypto.randomUUID();
      db.prepare(`
        INSERT INTO lessons (
          id, created_at, updated_at, last_seen_at, summary, error_type, context,
          root_cause, correct_approach, project_key, severity, recurrences, tags,
          source, confidence, mastered_scope, mastered_project_key, mastered_at, archived_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        timestamp,
        timestamp,
        timestamp,
        lesson.summary,
        lesson.error_type,
        lesson.context,
        lesson.root_cause,
        lesson.correct_approach,
        lesson.project_key,
        lesson.severity,
        1,
        JSON.stringify(lesson.tags),
        lesson.source,
        lesson.confidence,
        null,
        null,
        null,
        null,
      );

      db.exec('COMMIT');
      committed = true;
      return { id, lesson: getLesson(id, { db }), merged: false };
    } catch (error) {
      if (!committed) db.exec('ROLLBACK');
      throw error;
    }
  });
}

function searchLessons(input = {}, options = {}) {
  const query = (redactSensitiveText(input.query) || '').trim();
  const projectKey = normalizeProjectKey(input.project_key);
  const limit = Math.min(Math.max(Number(input.limit) || 5, 1), 10);
  const excludeSmokeTest = input.exclude_smoke_test !== false;

  return withDb(options, (db) => {
    let rows = [];

    if (query) {
      const safe = query.replace(/["*()^~@#&|!:<>[\]]/g, '').trim();
      const terms = safe ? safe.split(/\s+/).filter(Boolean) : [];
      const ftsQuery = terms.length
        ? terms.map(t => `"${t}"`).join(' OR ')
        : null;

      if (ftsQuery) {
        try {
          rows = db.prepare(`
            SELECT lessons.*
            FROM lessons_fts
            JOIN lessons ON lessons.rowid = lessons_fts.rowid
            WHERE lessons_fts MATCH ?
              AND lessons.archived_at IS NULL
              AND (lessons.tags NOT LIKE '%"smoke-test"%' OR ${excludeSmokeTest ? 0 : 1})
            ORDER BY rank
            LIMIT ?
          `).all(ftsQuery, limit * 3);
        } catch {
          rows = [];
        }
      }
    }

    if (!rows.length) {
      rows = db.prepare(`
        SELECT * FROM lessons
        WHERE archived_at IS NULL
          AND (tags NOT LIKE '%"smoke-test"%' OR ${excludeSmokeTest ? 0 : 1})
        ORDER BY COALESCE(last_seen_at, updated_at, created_at) DESC
        LIMIT ?
      `).all(limit);
    }

    const results = rows.map(row => {
      const lesson = rowToLesson(row);
      const ftsRank = row.rank;
      let score = ftsRank != null ? 1 / (1 + ftsRank) : 0.1;

      if (projectKey && lesson.project_key === projectKey) score += 0.35;
      if (lesson.recurrences > 1) score += Math.min(0.25, lesson.recurrences * 0.05);

      const shown = Number(lesson.shown_count ?? 0);
      if (shown > 0) {
        const eff = (shown - lesson.recurrences + 1) / Math.max(shown, 1);
        score += Math.max(0, eff * 0.3);
      }

      if (lesson.last_seen_at) {
        const ageDays = (Date.now() - Date.parse(lesson.last_seen_at)) / 86400000;
        if (Number.isFinite(ageDays)) score += Math.max(0, 0.2 - ageDays / 180);
      }
      if (lesson.mastered_scope === 'global') score *= 0.25;
      if (lesson.mastered_scope === 'project') {
        if (
          projectKey &&
          (lesson.mastered_project_key === projectKey ||
            (!lesson.mastered_project_key && lesson.project_key === projectKey))
        ) {
          score *= 0.5;
        } else if (!projectKey) {
          score *= 0.8;
        }
      }

      return { ...lesson, relevance: Number(score.toFixed(4)) };
    });

    const sorted = results
      .sort((a, b) => b.relevance - a.relevance || b.recurrences - a.recurrences)
      .slice(0, limit)
      .map(lesson => {
        const shown = Number(lesson.shown_count ?? 0);
        const ageDays = lesson.last_seen_at
          ? (Date.now() - Date.parse(lesson.last_seen_at)) / 86400000
          : 0;
        const masteredCandidate = shown >= 10 && lesson.recurrences <= 1 && ageDays > 30;
        return { ...lesson, mastered_candidate: masteredCandidate };
      });

    if (sorted.length) {
      const ids = sorted.map(r => `'${r.id}'`).join(',');
      try {
        db.exec(`UPDATE lessons SET shown_count = shown_count + 1 WHERE id IN (${ids})`);
      } catch { /* best-effort */ }
    }

    return sorted;
  });
}

function getLesson(id, options = {}) {
  return withDb(options, (db) => {
    const row = db.prepare('SELECT * FROM lessons WHERE id = ?').get(id);
    return rowToLesson(row);
  });
}

function listLessons(input = {}, options = {}) {
  const projectKey = normalizeProjectKey(input.project_key);
  const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
  const includeArchived = Boolean(input.include_archived);

  return withDb(options, (db) => {
    const rows = projectKey
      ? db
          .prepare(`
            SELECT * FROM lessons
            WHERE project_key = ? AND (? OR archived_at IS NULL)
            ORDER BY updated_at DESC
            LIMIT ?
          `)
          .all(projectKey, includeArchived ? 1 : 0, limit)
      : db
          .prepare(`
            SELECT * FROM lessons
            WHERE (? OR archived_at IS NULL)
            ORDER BY updated_at DESC
            LIMIT ?
          `)
          .all(includeArchived ? 1 : 0, limit);
    return rows.map(rowToLesson);
  });
}

function markLesson(id, input = {}, options = {}) {
  return withDb(options, (db) => {
    const timestamp = nowIso();
    const action = input.action || 'mastered';
    const scope = input.scope === 'global' ? 'global' : 'project';
    const projectKey = scope === 'project' ? normalizeProjectKey(input.project_key) : null;
    let result;

    if (action === 'archive') {
      result = db.prepare('UPDATE lessons SET archived_at = ?, updated_at = ? WHERE id = ?').run(timestamp, timestamp, id);
    } else if (action === 'unarchive') {
      result = db.prepare('UPDATE lessons SET archived_at = NULL, updated_at = ? WHERE id = ?').run(timestamp, id);
    } else if (action === 'unmastered') {
      result = db.prepare('UPDATE lessons SET mastered_scope = NULL, mastered_project_key = NULL, mastered_at = NULL, updated_at = ? WHERE id = ?').run(timestamp, id);
    } else {
      const row = db.prepare('SELECT project_key FROM lessons WHERE id = ?').get(id);
      const masteredProjectKey = scope === 'project' ? projectKey || row?.project_key || null : null;
      result = db.prepare('UPDATE lessons SET mastered_scope = ?, mastered_project_key = ?, mastered_at = ?, updated_at = ? WHERE id = ?').run(scope, masteredProjectKey, timestamp, timestamp, id);
    }

    if (!result.changes) return null;
    return getLesson(id, { db });
  });
}

function countRows(db, sql) {
  return db.prepare(sql).all();
}

function getStats(options = {}) {
  return withDb(options, (db) => {
    const rows = db.prepare(`
      SELECT summary, error_type, recurrences, shown_count, mastered_scope
      FROM lessons
      WHERE archived_at IS NULL AND shown_count > 0
      ORDER BY shown_count DESC
    `).all();

    const scored = rows.map(r => ({
      summary: r.summary,
      error_type: r.error_type,
      recurrences: r.recurrences,
      shown_count: r.shown_count,
      effectiveness: Number(((r.shown_count - r.recurrences + 1) / Math.max(r.shown_count, 1)).toFixed(3)),
      mastered: !!r.mastered_scope,
    })).sort((a, b) => b.effectiveness - a.effectiveness);

    return {
      total: db.prepare('SELECT COUNT(*) AS count FROM lessons').get().count,
      active: db.prepare('SELECT COUNT(*) AS count FROM lessons WHERE archived_at IS NULL').get().count,
      archived: db.prepare('SELECT COUNT(*) AS count FROM lessons WHERE archived_at IS NOT NULL').get().count,
      by_error_type: countRows(db, 'SELECT error_type, COUNT(*) AS count FROM lessons GROUP BY error_type ORDER BY count DESC'),
      by_severity: countRows(db, 'SELECT severity, COUNT(*) AS count FROM lessons GROUP BY severity ORDER BY count DESC'),
      by_project: countRows(db, 'SELECT project_key, COUNT(*) AS count FROM lessons GROUP BY project_key ORDER BY count DESC'),
      recurrence_total: db.prepare('SELECT COALESCE(SUM(recurrences), 0) AS count FROM lessons').get().count,
      most_effective: scored.slice(0, 3),
      least_effective: scored.reverse().slice(0, 3),
    };
  });
}

function makeReviewCandidate(input = {}, options = {}) {
  const candidate = normalizeLessonInput({
    ...(input.candidate || {}),
    source: 'review_candidate',
  });

  const result = {
    candidate: {
      ...candidate,
      evidence_summary: redactSensitiveText(input.evidence_summary || input.candidate?.evidence_summary),
    },
    accepted: Boolean(input.accept),
  };

  if (input.accept) {
    result.record = recordLesson(result.candidate, options);
  }

  return result;
}

function getTopRecurring(input = {}, options = {}) {
  const limit = Math.min(Math.max(Number(input.limit) || 3, 1), 5);
  const excludeSmokeTest = input.exclude_smoke_test !== false;

  return withDb(options, (db) => {
    const rows = db.prepare(`
      SELECT * FROM lessons
      WHERE archived_at IS NULL
        AND recurrences > 1
        AND mastered_scope IS NULL
        AND (tags NOT LIKE '%"smoke-test"%' OR ${excludeSmokeTest ? 0 : 1})
      ORDER BY recurrences DESC, last_seen_at DESC
      LIMIT ?
    `).all(limit);
    return rows.map(rowToLesson);
  });
}

exports.getTopRecurring = getTopRecurring;
exports.LESSONS_DIR = LESSONS_DIR;
exports.LESSONS_DB = LESSONS_DB;
exports.openLessonsDb = openLessonsDb;
exports.recordLesson = recordLesson;
exports.searchLessons = searchLessons;
exports.getLesson = getLesson;
exports.listLessons = listLessons;
exports.markLesson = markLesson;
exports.getStats = getStats;
exports.makeReviewCandidate = makeReviewCandidate;
