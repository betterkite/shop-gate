-- Original bytes retain the same per-file, actor and space storage limits.
ALTER TABLE workbench_chat_files
  DROP CONSTRAINT workbench_chat_files_mime_check,
  ADD CONSTRAINT workbench_chat_files_mime_check CHECK (mime IN (
    'text/plain', 'text/csv', 'text/markdown', 'application/json', 'text/tab-separated-values',
    'application/pdf', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  ));
