-- An approval does not need a draft behind it, and must keep everything required to pick it
-- up after a restart. SQLite cannot drop a foreign key, so the table is rebuilt.
CREATE TABLE approval_requests_v2 (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL,
  action        TEXT NOT NULL,
  required_role TEXT NOT NULL,
  strategy      TEXT NOT NULL DEFAULT 'parallel',
  status        TEXT NOT NULL DEFAULT 'pending',
  approvers     TEXT NOT NULL DEFAULT '[]',
  request       TEXT NOT NULL,
  channels      TEXT NOT NULL DEFAULT '[]',
  error         TEXT DEFAULT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  resolved_at   INTEGER DEFAULT NULL
);

-- Requests left open by the previous version cannot be resumed: close them. It also never ran
-- what was approved, and somebody may have done it by hand: a person must check those.
INSERT INTO approval_requests_v2 (
  id, session_id, action, required_role, strategy, status, approvers, request,
  created_at, expires_at, resolved_at
)
SELECT
  id,
  session_id,
  action,
  required_role,
  strategy,
  CASE
    WHEN status IN ('pending', 'queued') THEN 'timeout'
    WHEN status = 'approved' THEN 'needs_review'
    ELSE status
  END,
  COALESCE(approvers, '[]'),
  json_object(
    'id', id,
    'draft_id', draft_id,
    'action', action,
    'session_id', session_id,
    'required_role', required_role,
    'context', json(COALESCE(context, '{}')),
    'timeout_ms', timeout_ms
  ),
  created_at,
  created_at + timeout_ms,
  COALESCE(resolved_at, created_at + timeout_ms)
FROM approval_requests;

DROP TABLE approval_requests;
ALTER TABLE approval_requests_v2 RENAME TO approval_requests;

CREATE INDEX idx_approvals_status ON approval_requests (status);
