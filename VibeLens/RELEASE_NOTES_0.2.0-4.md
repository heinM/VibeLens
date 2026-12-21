# VibeLens 0.2.0-4 (Release Candidate 4)

This is a prerelease for hands-on evaluation. It is a large one: a Permissions tab for PostgreSQL objects, schema compare with migration SQL, CSV and Parquet import, Parquet export, a filter and a selection summary on results, manual-commit transactions, queries side by side, connections that recover after sleep or a network change, connection export and folders, and every dependency that can move brought to its latest version.

Installers: macOS universal (Apple Silicon and Intel), macOS Apple Silicon only (a smaller download), Windows x64 (`.exe` and `.msi`) and Linux x64 (`.AppImage` and `.deb`). None of them are signed. On macOS, open the app once through System Settings → Privacy & Security → Open Anyway. On Windows, SmartScreen shows "Windows protected your PC": choose More info → Run anyway.

## What changed since 0.2.0-3

### Permissions on PostgreSQL objects (issue #24)

Right-click a database, schema, table, view, materialized view, sequence, function or procedure in the sidebar and choose **Permissions…**.

- **See who may do what.** A grid of roles against the privileges that apply to that kind of object, read from the object's access list. It shows the owner, PUBLIC, grants made by a role other than the owner, and PostgreSQL's built-in defaults when no grant has been made on the object yet. `MAINTAIN` is offered on PostgreSQL 17 and later.
- **Change it in place.** Click a cell to grant a privilege, click again to grant it with the right to pass it on, and again to take it away. Add a role to the list, or use *all* and *none* on a row. Nothing runs until you review the SQL.
- **Change contained objects together.** A database lists its schemas, a schema lists its tables, views, sequences, functions and procedures, and a partitioned table lists its partitions at every level. Select any of them (there is a filter and a select-all) and grant or revoke in one go, with different privileges for tables, sequences and routines. For a schema you can also grant `USAGE` on the schema itself and set default privileges for objects created later.
- **Every statement is shown first.** The review lists each `GRANT`, `REVOKE` and `ALTER DEFAULT PRIVILEGES`, can be copied or opened in a SQL tab, runs in one transaction, and goes through the production confirmation. History keeps a one-line summary.
- **Under personal-data masking.** These reads are not exempt from masking. Role ids, privilege names and ordinary object names pass through untouched; an object whose own name looks like personal data is left out and counted in a warning, never guessed at.
- **What it does not cover.** Indexes have no privileges of their own in PostgreSQL; the table's apply. Column-level grants are counted and pointed out, but managed in SQL. Types, domains, languages, foreign servers and tablespaces are not in the sidebar and so have no Permissions entry. MySQL and Redshift keep the Roles & access tab only.

### Compare two PostgreSQL schemas and generate the migration SQL

Right-click a schema and choose **Compare with…**, or run **Compare schemas…** from the command palette. Source and target may be on different connections.

- **What is compared.** Tables (columns, types, nullability, defaults, identity; primary key, unique, check, exclusion and foreign key constraints; indexes), views, materialized views, sequences, functions and procedures (overloads separately), and enum types. Each difference is *only in source*, *only in target*, *different* or *could not be read*, with both definitions side by side. Identical objects are counted and hidden until asked for.
- **Migration SQL for the target.** Tick the differences you want and the tab writes ordered statements: drops first in dependency order, then types, sequences, tables, column changes, routines, constraints, indexes, foreign keys and views. Definitions come from the server (`pg_get_constraintdef`, `pg_get_indexdef`, `pg_get_viewdef`, `pg_get_functiondef`).
- **Destructive changes are opt-in.** Every `DROP`, and every type change that is not a known widening, is unticked by default and marked. Nothing runs before the review dialog; **Copy SQL** and **Open in SQL tab** let you take the script elsewhere. It runs on the target connection only, in one transaction, through the production confirmation.
- **Not compared, and listed in the tab:** privileges and owners, comments, triggers and rules, row-level security, partitions and their bounds, inheritance, extensions, aggregates, domains, composite and range types, collations, storage, column order and table data. A source table with triggers, policies or partitions is named in a notice.

### Import a CSV or Parquet file into a PostgreSQL table

Right-click a schema or table and choose **Import CSV or Parquet…**.

- Preview the first rows and the inferred column types, then load into an existing table (columns matched by name, mismatches shown) or a new one with editable names and types.
- The review shows the `CREATE TABLE` and a summary of the load. The load is a `COPY` in one transaction: a failure or a cancel leaves nothing behind, and progress is shown.
- CSV types are inferred from every row, conservatively: a column is boolean, bigint, numeric, date or timestamp only if every value parses. An unquoted empty field is NULL and `""` is an empty string; the preview shows which is which.
- An import is a write: it needs the typed confirmation on a production connection. The file path never comes from the webview. Limits: 4 GiB, 50 million rows, 1,600 columns.

### Export a result to Parquet

Parquet sits next to CSV and JSON in the export dialog. Integers, floats, booleans, decimals, dates, timestamps, binary and text keep their types; nulls stay null. As with CSV, the file holds exactly what the grid shows: a masked cell is written as `‹masked›`, which makes that column text.

### Filter loaded rows and summarise a selection

- **Filter.** A box in the result toolbar (⌘/Ctrl+F) narrows the rows already loaded to those containing the text, or `column:text` for one column, with an "n of m rows" count. It never re-runs the query. Copy and export then act on the filtered rows, and the toolbar and the export dialog say so.
- **Summary.** Select two or more cells for count, sum, average, minimum, maximum, distinct, NULL and masked counts. Sums of `bigint` and `numeric` are exact; sums that involve floats are marked "≈".
- **Masking.** A masked cell has no searchable text and is in no sum, so a filter cannot reveal what it hides.

### Transactions you can see and control (PostgreSQL)

- **Manual commit.** A SQL tab can switch from auto-commit to manual commit. The tab then keeps one server session while a transaction is open, with **Commit** and **Rollback** in the toolbar.
- **Always visible.** A badge on the tab and in the toolbar whenever the tab holds an open transaction, including one you opened yourself with `BEGIN`; a warning after a chosen idle time; a prompt when closing the tab or quitting.
- **Aborted and lost transactions are said plainly.** A failed statement shows the aborted state and offers Rollback; a `COMMIT` typed in a failed transaction is reported as the rollback it is. If the session is lost, the tab says the transaction is gone and nothing in it was committed, or, when a `COMMIT` was in flight at that moment, that it may or may not have been committed. It never reconnects and carries on.
- **Still guarded.** Every statement goes through the production confirmation, and so does every Commit, typed or pressed. In manual commit nothing becomes permanent without one: after a script's own `COMMIT` or `ROLLBACK` the engine opens a new transaction for the statements that follow. Manual commit is unavailable through pg-proxy in shunt mode, and the tab says why.
- **Masking and kept sessions.** A query on a session that holds a transaction is never exempt from value masking, so a temporary table named like a catalog table cannot be read back unmasked. A PostgreSQL read that is exempt (the catalog reads behind Roles & access and similar) now resolves names in `pg_catalog` only, so a role whose `search_path` puts a look-alike table ahead of the catalog can no longer have it read unmasked. That hole was present in earlier candidates.

### Queries side by side (PostgreSQL)

**Run alongside** gives a second query its own session and result while the first is still running, and each can be cancelled on its own. A long query in one tab never holds up other tabs or the sidebar. Tab sessions are capped at the pool size less one, so browsing always has a session; over the cap the run is refused at once with the numbers. A tab with an open transaction runs one statement at a time.

### Connections that recover (PostgreSQL)

- A session that died while the laptop slept or the network changed is found within seconds and replaced, the SSH tunnel and credentials included, and you are told once.
- A statement that may have reached the server is never sent again. Only a failure before anything was sent is retried, once.
- **Cancel** returns at once, also on a dead network; the server is told in the background and the session is discarded.

### Share connections, without secrets

- **Export connections…** (next to Import in the sidebar, and in the command palette) writes the chosen connections to a versioned JSON file. Passwords, tokens, keys, passphrases, pinned host keys and anything from the keychain are never written; a connection whose settings embed a credential is left out and listed.
- **Import** reads such a file through the existing import dialog, adds connections as new ones and never overwrites. An imported connection always has masking on and AI data access at schema-only at most, whatever the file says. Key-file paths are machine-specific and are pointed out.

### Folders, and the connection on every tab

- Put connections in named folders from the connection's menu; folders collapse, and work alongside grouping by environment.
- Each tab shows its connection and database on a second line, and production tabs are marked **PROD** with a red tint.

### Dependencies

- **Rust:** Tauri 2.13 (wry 0.58), russh 0.66, rustls 0.23.49, tokio 1.54.2, tokio-postgres 0.7.19, redis 1.8.5, the AWS SDK crates, and the rest of the lockfile.
- **Frontend:** Vite 8.4.4, Vitest 5.1.2, TypeScript 7.1, React 19.3, Monaco 0.58, TanStack Query and Virtual, lucide-react 1.94, Tauri API and CLI 2.13, and DOMPurify 3.5.2.
- **GitHub Actions:** setup-node 7.2.0, tauri-action 1.0.1 and the current stable Rust toolchain action.
- **Athena:** `aws-sdk-athena` 1.138 speaks a REST-style protocol where earlier versions used a target header. The engine needed no change; the mocked test suite was ported to the new protocol. This has not been run against live Athena.
- **Security:** the `glib` advisory GHSA-wrw7-89jp-8q8g is closed by the Tauri update, which moves the Linux GTK bindings to glib 0.22. Vite had no open advisory before or after: 8.3.8 already contained this year's fixes, including the critical development-server one (CVE-2026-140097). The CI dependency audit (RustSec and npm) passes.
- **Still held back:** DataFusion stays on 54 and sqlx on 0.8, because `iceberg` 0.11.0 is still the newest release and requires them (issues #11 and #12). The `rsa` advisory GHSA-c38w-74pg-36hr therefore stays open in the lockfile; the affected `rsa` 0.9 belongs to a sqlx MySQL driver that VibeLens never builds.

## Verification

- **CI** ran on the commit this candidate is built from, on Linux, macOS and Windows: formatting, clippy with warnings denied, the core unit tests on all three, the integration suites against real PostgreSQL and Valkey on Linux, the frontend typecheck, unit tests and build, and the RustSec and npm audits. See the checks on the release pull request.
- **Against PostgreSQL 17 in a container:** every catalog read and statement shape of the Permissions tab, with names containing quotes, semicolons and comment markers; schema compare on two schemas that differ in every supported way (the generated script applied and a second comparison found nothing left but the differences that get no SQL by design); CSV and Parquet round trips with awkward values, a failed and a cancelled import; killed backends, a silently dead socket, a dead tunnel, cancel on a dead network, the whole manual-commit life cycle and overlapping queries.
- **Masking:** tests push the Permissions and compare reads through the real masker; a masked result exported to Parquet is searched for the real value; an exported connections file is searched for planted secrets across every engine and secret-bearing option.
- **An independent review** of the new session, transaction and import code, run before tagging, reproduced five defects against the server (a masking bypass through a kept session, an orphaned session, two wrong outcome reports and auto-commit inside manual mode). All five are fixed in this candidate, each with a test. The production write guard, never sending a statement twice, read-only enforcement, the AI agent's isolation from a tab's session and the import path held.
- **The app** was built and started in development mode on macOS and stayed up without errors in its log. **None of the new screens has been used by hand yet**: they are covered by unit, render and integration tests only. That is what this candidate is for.
- **The Linux installers** are built on Ubuntu 22.04, while CI runs on 24.04. The system library versions the updated GTK and WebKit bindings ask for are met by 22.04 according to their manifests; the release build itself is the first real check.

## Known follow-up

- **Not yet tried by hand:** all of the new screens listed above, on every platform; the Permissions tab on PostgreSQL versions before 17 (listing a schema's functions needs 11 or later).
- **Masking exemption on Redshift and Iceberg (present in earlier candidates, not fixed here):** the catalog-read exemption is decided from the statement text. On Redshift a `search_path` that puts a look-alike table (for example a user table named `pg_roles`) ahead of the catalog can have it read without value masking; the PostgreSQL fix was not applied there because it could not be checked against a Redshift server. On an Iceberg connection a table with such a name would be treated the same way. Columns whose names mark them as secret are still masked in both cases.
- **A REVOKE takes away only what the role running it granted**, or what the owner granted when run by the owner or a superuser. Grants made by another role stay, and the Permissions tab shows them after the refresh.
- **Schema compare:** the default selection is not guaranteed to run as is (PostgreSQL refuses to change the type of a column a view uses; a default that calls a function created later in the same script fails). The script rolls back, and has to be split by hand. New enum values are committed as a separate first step, so a later failure does not undo them. If the two connections have different `search_path`s the tab warns, and the script may fail. `BEGIN ATOMIC` routines, generated-column expressions and removed or reordered enum values are detected but get no SQL. A definition containing a literal that looks like personal data (a real e-mail address, a card-like number) shows as "could not be read" while masking is on.
- **Import:** PostgreSQL only; MySQL is not built. There is no command palette entry. The preview shows the local file unmasked. An import counts against the session cap and is refused, not queued, when tabs use every session.
- **Results filter and summary:** SQL results only, not the table tab. `money` values are not summed. Distinct compares as text, so `1.0` and `1.00` differ. A filter set before switching to Plan view still applies to copy.
- **Transactions:** moving a tab with an open transaction to another connection rolls it back with a notice, not a prompt. Read-only and Explain runs are refused inside an open transaction. How quickly a peer that dies mid-statement is noticed depends on TCP keepalives (about a minute; about 90 seconds through an SSH tunnel) and was not exercised in a test. Resilience, manual commit and Run alongside are PostgreSQL only. One failed attempt to open a new session closes the other kept transactions on that connection, and their tabs are told. A cancelled `COMMIT` that was still waiting is reported as "may or may not have been committed" even if it rolled back.
- **Connections:** the connection wizard has no folder field (use the connection's menu). Groups in DBeaver or DataGrip files are not turned into folders. A newly added nested connection option would be exported unless it is recognised as a credential; the test that guards this covers today's options.
- **Local AI endpoint:** the provider settings already take a base URL (Ollama is recognised), so nothing was added. It was not tried against a local server for this release.
- Everything listed under "Known follow-up" for 0.2.0-3 and 0.2.0-1 still applies (`RELEASE_NOTES_0.2.0-3.md`, `RELEASE_NOTES_0.2.0-1.md`).

## Licence and privacy

VibeLens is free for personal use; commercial use needs a paid licence or written approval (see `LICENCE.md`). It sends no telemetry. In Assist and Agent modes it sends prompts and the schema and results you permit to the AI provider you configure, and nothing otherwise.
