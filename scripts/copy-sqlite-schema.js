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
const approvalMigrationSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "migrations",
  "3-to-4.sql",
);
const approvalMigrationDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "migrations",
  "3-to-4.sql",
);
const retryOverrideMigrationSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "migrations",
  "4-to-5.sql",
);
const retryOverrideMigrationDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "migrations",
  "4-to-5.sql",
);
const signedApprovalMigrationSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "migrations",
  "5-to-6.sql",
);
const signedApprovalMigrationDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "migrations",
  "5-to-6.sql",
);
const simulationMigrationSource = resolve(
  projectRoot,
  "src",
  "orchestration",
  "persistence",
  "migrations",
  "6-to-7.sql",
);
const simulationMigrationDestination = resolve(
  projectRoot,
  "dist",
  "orchestration",
  "persistence",
  "migrations",
  "6-to-7.sql",
);
mkdirSync(dirname(approvalMigrationDestination), { recursive: true });
copyFileSync(approvalMigrationSource, approvalMigrationDestination);
mkdirSync(dirname(retryOverrideMigrationDestination), { recursive: true });
copyFileSync(retryOverrideMigrationSource, retryOverrideMigrationDestination);
mkdirSync(dirname(signedApprovalMigrationDestination), { recursive: true });
copyFileSync(signedApprovalMigrationSource, signedApprovalMigrationDestination);
mkdirSync(dirname(simulationMigrationDestination), { recursive: true });
copyFileSync(simulationMigrationSource, simulationMigrationDestination);
