# VibeLens 0.2.0-3 (Release Candidate 3)

This is a prerelease for hands-on evaluation. It adds a direct Redshift connection with Microsoft Entra sign-in, a Roles & access tab, Touch ID for saved secrets on macOS, and personal-data masking that is on for every connection.

Installers: macOS universal (Apple Silicon and Intel), macOS Apple Silicon only (a smaller download), Windows x64 (`.exe` and `.msi`) and Linux x64 (`.AppImage` and `.deb`). None of them are signed. On macOS, open the app once through System Settings → Privacy & Security → Open Anyway. On Windows, SmartScreen shows "Windows protected your PC": choose More info → Run anyway.

## Read this before upgrading

- **Results are masked by default.** After the upgrade every connection, including the ones you already saved, shows personal data as "masked" chips. To see real values on a connection, edit it, turn off **Mask personal data** and type the connection's name to confirm.
- **Saved secrets move on a Mac with Touch ID.** They are copied from the keychain into an encrypted file that Touch ID unlocks once per launch, and the keychain copy is removed after the first save. Set `VIBELENS_SECRETS=keychain` to keep using the keychain.

## What changed since 0.2.0-2

- **Redshift, direct, with Microsoft Entra sign-in.** Connects to the cluster the way a JDBC client does: sign in through the browser, then the token goes to Redshift over verified TLS. No AWS permissions are needed. It also works through a pg-proxy in front of Redshift.
- **Roles & access tab** for Postgres, MySQL and Redshift: users, roles and groups, memberships and privileges, with create, edit, set password, rename, drop, grant and revoke. Every change is shown as SQL first, and the production confirmation applies.
- **Personal-data masking.** Values are masked before they reach the screen or the AI assistant: the results grid and viewers, copy, CSV and JSON export, the table editor, the Valkey inspector and console, and error messages that quote row values. Columns are recognised by name, and values by pattern (e-mail, card, IBAN, ID numbers, IP addresses, tokens and keys). Turning masking off for a connection is recorded in an audit file in the configuration folder.
- **Touch ID for saved secrets** on macOS, replacing the keychain password prompt.
- **Production confirmation dialog:** the button stays disabled until the connection name is typed, the name is shown as written, and capitals and stray spaces are ignored. Before, the button could be clicked and did nothing.
- **Worksheets** can be reloaded from their file, and **connections are grouped by environment** in the sidebar.
- **pg-proxy 1.6.0:** the session reset between runs works with its JWT session policy, and a session whose role changed is discarded instead of reused.
- **Security fixes** in dependencies: `cookie` 0.18.3, `curve25519-dalek` 5.1.0, `serde_json` 1.0.157, `p521` 0.14.1 and `dompurify` 3.5.1.
- **Security review** of this candidate's changes: one medium and three low findings, all fixed in this build, along with the hardening notes.

## Verification

- CI ran for this candidate: formatting and clippy clean, the Rust tests pass on Linux against Postgres 17 (TLS), MySQL 8.4 and Valkey, the core compiles and its unit tests pass on macOS and Windows, the frontend typecheck, 1,041 tests and build pass, and `cargo audit` and `npm audit` are clean.
- The Roles & access statements for Postgres and MySQL were run against Postgres 16 and MySQL 8.4 in containers.
- The Postgres path was run against pg-proxy 1.6.0 with JWT logins before the security fixes.

## Known follow-up

- **Not yet tried against real services:** the Entra sign-in to a Redshift cluster, Redshift through a proxy, the Roles & access SQL on Redshift, and the session-reset security fix against a real pg-proxy.
- **Masking is a guard against accidental exposure, not access control.** The database still sees real values, so filters and expressions in your own SQL can reveal them. Names and street addresses are recognised only by column name, so a renamed column (`SELECT first_name AS x`) is shown. Valkey key names and schema details such as column defaults and comments are not masked. Results already open are not refreshed when the setting changes.
- **Windows and Linux installers have not been launched by anyone yet.** Treat them as untested; reports are welcome.
- Everything listed under "Known follow-up" for 0.2.0-1 still applies (`RELEASE_NOTES_0.2.0-1.md`).
