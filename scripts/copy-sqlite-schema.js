const { copyFileSync, mkdirSync } = require("node:fs");
const { dirname, resolve } = require("node:path");

const projectRoot = resolve(__dirname, "..");
const schemaSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "schema.sql",
);
const schemaDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "schema.sql",
);
const migrationSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "migrations",
  "1-to-2.sql",
);
const migrationDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "migrations",
  "1-to-2.sql",
);
const retryMigrationSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "migrations",
  "2-to-3.sql",
);
const retryMigrationDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "migrations",
  "2-to-3.sql",
);

mkdirSync(dirname(schemaDestination), { recursive: true });
mkdirSync(dirname(migrationDestination), { recursive: true });
mkdirSync(dirname(retryMigrationDestination), { recursive: true });
copyFileSync(schemaSource, schemaDestination);
copyFileSync(migrationSource, migrationDestination);
copyFileSync(retryMigrationSource, retryMigrationDestination);
