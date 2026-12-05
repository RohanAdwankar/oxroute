-- Enforce link invariants in the transaction that changes the graph, across all callers.
CREATE TRIGGER IF NOT EXISTS task_graph_insert AFTER INSERT ON tasks
BEGIN
 SELECT RAISE(ABORT, 'task parent chain contains a missing task or cycle')
 WHERE NEW.parent_task_id != '' AND NOT EXISTS (
  WITH RECURSIVE chain(id,next) AS (
   SELECT id,parent_task_id FROM tasks WHERE id=NEW.id
   UNION SELECT t.id,t.parent_task_id FROM tasks t JOIN chain c ON t.id=c.next
  ) SELECT 1 FROM chain WHERE next=''
 );
 SELECT RAISE(ABORT, 'task blocker chain contains a missing task or cycle')
 WHERE NEW.blocked_by_task_id != '' AND NOT EXISTS (
  WITH RECURSIVE chain(id,next) AS (
   SELECT id,blocked_by_task_id FROM tasks WHERE id=NEW.id
   UNION SELECT t.id,t.blocked_by_task_id FROM tasks t JOIN chain c ON t.id=c.next
  ) SELECT 1 FROM chain WHERE next=''
 );
END;
CREATE TRIGGER IF NOT EXISTS task_graph_update AFTER UPDATE OF parent_task_id,blocked_by_task_id ON tasks
BEGIN
 SELECT RAISE(ABORT, 'task parent chain contains a missing task or cycle')
 WHERE NEW.parent_task_id IS NOT OLD.parent_task_id AND NEW.parent_task_id != '' AND NOT EXISTS (
  WITH RECURSIVE chain(id,next) AS (
   SELECT id,parent_task_id FROM tasks WHERE id=NEW.id
   UNION SELECT t.id,t.parent_task_id FROM tasks t JOIN chain c ON t.id=c.next
  ) SELECT 1 FROM chain WHERE next=''
 );
 SELECT RAISE(ABORT, 'task blocker chain contains a missing task or cycle')
 WHERE NEW.blocked_by_task_id IS NOT OLD.blocked_by_task_id AND NEW.blocked_by_task_id != '' AND NOT EXISTS (
  WITH RECURSIVE chain(id,next) AS (
   SELECT id,blocked_by_task_id FROM tasks WHERE id=NEW.id
   UNION SELECT t.id,t.blocked_by_task_id FROM tasks t JOIN chain c ON t.id=c.next
  ) SELECT 1 FROM chain WHERE next=''
 );
END;
