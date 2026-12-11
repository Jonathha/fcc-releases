DELETE FROM release_files
WHERE revision IN (SELECT revision FROM releases WHERE kind = 'content');

DELETE FROM release_audit
WHERE revision IN (SELECT revision FROM releases WHERE kind = 'content');

DELETE FROM releases WHERE kind = 'content';
DROP TABLE release_files;
DROP TABLE github_connection_pending;
DROP TABLE github_connection;
