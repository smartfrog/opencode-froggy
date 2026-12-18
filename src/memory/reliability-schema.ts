export const MEMORY_SCHEMA_VERSION = 6

export const BRAIN_SCHEMA = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    parent_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('todo', 'in-progress', 'review', 'blocked', 'done')),
    description TEXT NOT NULL DEFAULT '',
    refs TEXT NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  );
  CREATE INDEX idx_tasks_active_updated ON tasks(archived_at, status, updated_at DESC, id);
  CREATE INDEX idx_tasks_parent ON tasks(parent_id) WHERE parent_id IS NOT NULL;

  CREATE TABLE task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('delivery', 'review', 'build', 'decision', 'blocker', 'note')),
    summary TEXT NOT NULL,
    sha TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    evidence_path TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
  );
  CREATE INDEX idx_task_events_task ON task_events(task_id, id DESC);

  CREATE TABLE knowledge (
    version INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content TEXT NOT NULL,
    sources TEXT NOT NULL DEFAULT '[]',
    pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0, 1)),
    status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'superseded')),
    superseded_by TEXT,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_knowledge_topic_status ON knowledge(status, topic, id);
  CREATE INDEX idx_knowledge_pinned ON knowledge(pinned, status) WHERE pinned = 1;

  CREATE TABLE memory_revisions (
    entity TEXT NOT NULL CHECK(entity IN ('task', 'knowledge')),
    entity_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    operation TEXT NOT NULL CHECK(operation IN ('save', 'remove')),
    snapshot TEXT NOT NULL,
    recorded_at INTEGER NOT NULL,
    UNIQUE(entity, entity_id, version, operation)
  );

  CREATE VIRTUAL TABLE tasks_search USING fts5(
    id, title, summary, description,
    content='tasks', content_rowid='rowid',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER tasks_search_insert AFTER INSERT ON tasks BEGIN
    INSERT INTO tasks_search(rowid, id, title, summary, description)
    VALUES (new.rowid, new.id, new.title, new.summary, new.description);
  END;
  CREATE TRIGGER tasks_search_delete AFTER DELETE ON tasks BEGIN
    INSERT INTO tasks_search(tasks_search, rowid, id, title, summary, description)
    VALUES ('delete', old.rowid, old.id, old.title, old.summary, old.description);
  END;
  CREATE TRIGGER tasks_search_update AFTER UPDATE OF title, summary, description ON tasks
  WHEN old.title != new.title OR old.summary != new.summary OR old.description != new.description
  BEGIN
    INSERT INTO tasks_search(tasks_search, rowid, id, title, summary, description)
    VALUES ('delete', old.rowid, old.id, old.title, old.summary, old.description);
    INSERT INTO tasks_search(rowid, id, title, summary, description)
    VALUES (new.rowid, new.id, new.title, new.summary, new.description);
  END;

  CREATE VIRTUAL TABLE task_events_search USING fts5(
    task_id, kind, summary, sha, session_id, evidence_path,
    content='task_events', content_rowid='id',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER task_events_search_insert AFTER INSERT ON task_events BEGIN
    INSERT INTO task_events_search(rowid, task_id, kind, summary, sha, session_id, evidence_path)
    VALUES (new.id, new.task_id, new.kind, new.summary, new.sha, new.session_id, new.evidence_path);
  END;
  CREATE TRIGGER task_events_search_delete AFTER DELETE ON task_events BEGIN
    INSERT INTO task_events_search(task_events_search, rowid, task_id, kind, summary, sha, session_id, evidence_path)
    VALUES ('delete', old.id, old.task_id, old.kind, old.summary, old.sha, old.session_id, old.evidence_path);
  END;

  CREATE VIRTUAL TABLE knowledge_search USING fts5(
    id, title, topic, summary, content,
    content='knowledge', content_rowid='version',
    tokenize='unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER knowledge_search_insert AFTER INSERT ON knowledge BEGIN
    INSERT INTO knowledge_search(rowid, id, title, topic, summary, content)
    VALUES (new.version, new.id, new.title, new.topic, new.summary, new.content);
  END;
  CREATE TRIGGER knowledge_search_delete AFTER DELETE ON knowledge BEGIN
    INSERT INTO knowledge_search(knowledge_search, rowid, id, title, topic, summary, content)
    VALUES ('delete', old.version, old.id, old.title, old.topic, old.summary, old.content);
  END;
  CREATE TRIGGER knowledge_search_update AFTER UPDATE ON knowledge BEGIN
    INSERT INTO knowledge_search(knowledge_search, rowid, id, title, topic, summary, content)
    VALUES ('delete', old.version, old.id, old.title, old.topic, old.summary, old.content);
    INSERT INTO knowledge_search(rowid, id, title, topic, summary, content)
    VALUES (new.version, new.id, new.title, new.topic, new.summary, new.content);
  END;

  PRAGMA user_version=6;
`
