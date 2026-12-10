// MySQL accounts and roles (MySQL 8.0+): mysql.user for accounts, mysql.role_edges for who has
// which role, SHOW GRANTS for privileges. A role is an account that cannot sign in (locked, no
// password), which is how MySQL itself creates one. No password hash is ever read.
import {
  AccessSqlError,
  MASK,
  checkName,
  checkPrivileges,
  checkSecret,
  errorOf,
  numberOrNull,
  principalLabel,
  quoteBacktick,
  rowsOf,
  stmt,
  text,
  truthy,
  type AccessDialect,
  type AccessOverview,
  type GrantRow,
  type GrantScope,
  type Membership,
  type Principal,
  type Stmt,
  type TargetDef,
} from "./accessModel";

/**
 * `'text'` for MySQL. A backslash is refused rather than escaped: whether it is an escape
 * character depends on the server's sql_mode (NO_BACKSLASH_ESCAPES), so no spelling is right on
 * every server.
 */
export function myLiteral(s: string, what: string): string {
  if (s.includes("\\")) throw new AccessSqlError(`${what} contains a backslash, which MySQL reads differently depending on the server's SQL mode. Use a SQL tab for this one.`);
  return `'${s.replace(/'/g, "''")}'`;
}

/** A user name typed in a form: trimmed and checked. */
function typedName(name: string): string {
  const n = name.trim();
  if (n.length > 32) throw new AccessSqlError("A MySQL user name is at most 32 characters.");
  return myLiteral(checkName(n, "Name", 32), "The name");
}

/** `'user'@'host'` for a new account typed in a form: trimmed, and an empty host means any host. */
export function myAccount(name: string, host: string): string {
  return `${typedName(name)}@${myLiteral(checkName(host || "%", "Host", 255), "The host")}`;
}

/**
 * `'user'@'host'` for an account read from the server, quoted exactly as it is. Trimming it or
 * defaulting its host could address a different, look-alike account, so one that would need
 * that is refused.
 */
export function myExistingAccount(name: string, host: string | null): string {
  const q = existingParts(name, host);
  return `${q.user}@${q.host}`;
}

function existingParts(name: string, host: string | null): { user: string; host: string } {
  const cannot = (why: string) => new AccessSqlError(`The account ${JSON.stringify(name)}@${JSON.stringify(host ?? "")} ${why}, so this tab cannot address it safely. Use a SQL tab for this one.`);
  if (host === null) throw cannot("has no host");
  if (name !== name.trim() || host !== host.trim()) throw cannot("has spaces at the start or end of its name or host");
  if (!name) throw cannot("has an empty user name");
  // An empty host is a real, distinct host value: quote it as it is, never as '%'.
  return { user: myLiteral(checkName(name, "The name", 255), "The name"), host: host === "" ? "''" : myLiteral(checkName(host, "The host", 255), "The host") };
}

const ref = (p: Principal) => myExistingAccount(p.name, p.host);
/** NUL cannot occur in a user name or a host, so ids cannot collide (`'a@b'@'c'` and `'a'@'b@c'`). */
export const myId = (user: string, host: string) => `${user}\u0000${host}`;

const GLOBAL_PRIVS = ["ALL PRIVILEGES", "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "CREATE VIEW", "SHOW VIEW", "EXECUTE", "PROCESS", "RELOAD", "SHOW DATABASES", "CREATE USER", "REPLICATION CLIENT", "REPLICATION SLAVE"];
const DB_PRIVS = ["ALL PRIVILEGES", "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "CREATE VIEW", "SHOW VIEW", "EXECUTE", "TRIGGER", "REFERENCES", "CREATE TEMPORARY TABLES", "LOCK TABLES", "EVENT", "CREATE ROUTINE", "ALTER ROUTINE"];
const TABLE_PRIVS = ["ALL PRIVILEGES", "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "REFERENCES", "TRIGGER", "CREATE VIEW", "SHOW VIEW"];
const TARGETS: TargetDef[] = [
  { type: "global", label: "Everything (*.*)", fields: [], privileges: GLOBAL_PRIVS },
  { type: "database", label: "Database", fields: [{ key: "database", label: "Database" }], privileges: DB_PRIVS },
  { type: "table", label: "Table or view", fields: [{ key: "database", label: "Database" }, { key: "table", label: "Table or view" }], privileges: TABLE_PRIVS },
];

const SYSTEM = /^(mysql\.(sys|session|infoschema)|rdsadmin|rdsrepladmin|azure_superuser|mariadb\.sys)$/;

type GrantToken = { k: "word" | "id" | "str" | "punct"; v: string };

/**
 * The tokens of one SHOW GRANTS line, or null for anything this reader does not know. Quoted
 * names are read first and whole, so a name cannot pose as a keyword or end a clause.
 */
function grantTokens(line: string): GrantToken[] | null {
  const out: GrantToken[] = [];
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (/\s/.test(c)) {
      i++;
    } else if (c === "`" || c === "'") {
      let v = "";
      let j = i + 1;
      for (;;) {
        if (j >= line.length) return null;
        if (line[j] === c) {
          if (line[j + 1] !== c) break;
          j++;
        }
        v += line[j++];
      }
      // A backslash in a string literal depends on the SQL mode: not something to read back.
      if (c === "'" && v.includes("\\")) return null;
      out.push({ k: c === "`" ? "id" : "str", v });
      i = j + 1;
    } else if (",().*@".includes(c)) {
      out.push({ k: "punct", v: c });
      i++;
    } else {
      const w = /^[A-Za-z_][A-Za-z0-9_]*/.exec(line.slice(i));
      if (!w) return null;
      out.push({ k: "word", v: w[0] });
      i += w[0].length;
    }
  }
  return out;
}

/** A privilege as SHOW GRANTS writes it: upper-case words (`SELECT`, `CREATE TEMPORARY TABLES`, `BACKUP_ADMIN`). */
const PRIVILEGE = /^[A-Z]+(?:_[A-Z]+)*(?: [A-Z]+(?:_[A-Z]+)*)*$/;

/**
 * One line of SHOW GRANTS, as a privilege row. Role grants (`GRANT r TO u`) are memberships and
 * return null, as does any line that does not parse completely: the REVOKE is rebuilt from the
 * parsed parts, re-quoted, and never from the server's text.
 */
export function parseShowGrant(line: string, account: string): GrantRow | null {
  const t = grantTokens(line.trim());
  if (!t) return null;
  let i = 0;
  const word = (w: string) => (t[i]?.k === "word" && t[i].v.toUpperCase() === w ? (i++, true) : false);
  const punct = (c: string) => (t[i]?.k === "punct" && t[i].v === c ? (i++, true) : false);
  const ident = (): string | null => (t[i]?.k === "id" ? t[i++].v : null);
  /** `*`, or a backtick-quoted name. */
  const part = (): { star: boolean; name: string } | null => (punct("*") ? { star: true, name: "*" } : ((n) => (n === null ? null : { star: false, name: n }))(ident()));

  if (!word("GRANT")) return null;
  const privs: { name: string; columns: string[] | null }[] = [];
  do {
    const words: string[] = [];
    while (t[i]?.k === "word" && t[i].v.toUpperCase() !== "ON") words.push(t[i++].v);
    const name = words.join(" ");
    if (!PRIVILEGE.test(name)) return null;
    let columns: string[] | null = null;
    if (punct("(")) {
      columns = [];
      do {
        const c = ident();
        if (c === null) return null;
        columns.push(c);
      } while (punct(","));
      if (!punct(")")) return null;
    }
    privs.push({ name, columns });
  } while (punct(","));

  if (!word("ON")) return null;
  const kind = ["FUNCTION", "PROCEDURE", "TABLE"].find((k) => word(k)) ?? null;
  const db = part();
  if (!db || !punct(".")) return null;
  const obj = part();
  if (!obj || (db.star && !obj.star)) return null;
  if (!word("TO")) return null;
  const accountPart = () => (t[i]?.k === "id" || t[i]?.k === "str" ? (i++, true) : false);
  if (!accountPart() || !punct("@") || !accountPart()) return null;
  let grantable = false;
  if (word("WITH")) {
    if (!word("GRANT") || !word("OPTION")) return null;
    grantable = true;
  }
  if (i !== t.length) return null;

  const privText = (p: { name: string; columns: string[] | null }) => (p.columns ? `${p.name} (${p.columns.map(quoteBacktick).join(", ")})` : p.name);
  const q = (x: { star: boolean; name: string }) => (x.star ? "*" : quoteBacktick(x.name));
  const on = `${kind ? `${kind} ` : ""}${q(db)}.${q(obj)}`;
  const scope: GrantScope = kind === "FUNCTION" || kind === "PROCEDURE" ? "other" : db.star ? "global" : obj.star ? "database" : "table";
  // USAGE means "no privileges": there is nothing to take away unless it can be granted on.
  const real = privs.filter((p) => p.name !== "USAGE").map(privText);
  const revokeList = [...real, ...(grantable ? ["GRANT OPTION"] : [])];
  return {
    scope,
    object: `${db.name}.${obj.name}`,
    privileges: privs.map(privText),
    grantable,
    revoke: revokeList.length ? [stmt(`REVOKE ${revokeList.join(", ")} ON ${on} FROM ${account}`)] : null,
  };
}

export const mysqlAccess: AccessDialect = {
  engineLabel: "MySQL",
  kinds: [
    { kind: "user", label: "User", hint: "An account that signs in with a password." },
    { kind: "role", label: "Role", hint: "A named set of privileges that is granted to users (MySQL 8.0 and later)." },
  ],
  attrs: [
    { id: "locked", label: "Account locked", hint: "ACCOUNT LOCK: the account exists but cannot sign in.", kinds: ["user"] },
    { id: "defaultRoles", label: "Roles active at sign-in", hint: "DEFAULT ROLE ALL: without it a granted role does nothing until the session runs SET ROLE.", kinds: ["user"] },
  ],
  hasHost: true,
  transactional: false,
  hasPassword: (kind) => kind === "user",
  hasConnLimit: (kind) => kind === "user",
  hasValidUntil: () => false,
  canRename: () => true,
  canJoin: (role, member) => role.kind === "role" && role.id !== member.id,
  hasAdminOption: () => true,
  hasGrantOption: true,
  grantScopeNote: () => "What SHOW GRANTS reports for this account on the whole server. Privileges it gets through a role are listed on the role.",

  overviewQueries: () => [
    { key: "users", sql: "SELECT User, Host, account_locked, password_expired, plugin, authentication_string = '' AS no_password, max_user_connections, Super_priv, Create_user_priv FROM mysql.user ORDER BY User, Host" },
    { key: "usersBasic", sql: "SELECT User, Host FROM mysql.user ORDER BY User, Host" },
    { key: "edges", sql: "SELECT FROM_USER, FROM_HOST, TO_USER, TO_HOST, WITH_ADMIN_OPTION FROM mysql.role_edges" },
    { key: "defaults", sql: "SELECT USER, HOST, COUNT(*) AS n FROM mysql.default_roles GROUP BY USER, HOST" },
    { key: "me", sql: "SELECT CURRENT_USER() AS me" },
  ],

  parseOverview(res): AccessOverview {
    const warnings: string[] = [];
    const full = res.users?.ok === true;
    const usersError = errorOf(res, "users");
    const basicError = errorOf(res, "usersBasic");
    if (!full && basicError) warnings.push(`The accounts could not be read (this needs SELECT on the mysql system database): ${basicError}`);
    else if (!full && usersError) warnings.push(`Only account names could be read; this server does not report lock state or roles the way MySQL 8.0 does (${usersError}).`);
    const edgesError = errorOf(res, "edges");
    if (edgesError && (full || !basicError)) warnings.push(`Role memberships could not be read (roles need MySQL 8.0 or later): ${edgesError}`);

    const memberships: Membership[] = rowsOf(res, "edges").map((e) => ({
      role: myId(text(e.from_user), text(e.from_host)),
      member: myId(text(e.to_user), text(e.to_host)),
      admin: truthy(e.with_admin_option),
    }));
    const usedAsRole = new Set(memberships.map((m) => m.role));
    const withDefaults = new Set(rowsOf(res, "defaults").map((d) => myId(text(d.user), text(d.host))));

    const principals: Principal[] = rowsOf(res, full ? "users" : "usersBasic").map((u): Principal => {
      const name = text(u.user);
      const host = text(u.host);
      const id = myId(name, host);
      const locked = truthy(u.account_locked);
      const expired = truthy(u.password_expired);
      const noPassword = truthy(u.no_password);
      const isRole = usedAsRole.has(id) || (locked && expired && noPassword);
      const limit = numberOrNull(u.max_user_connections);
      const notes: string[] = [];
      if (!isRole && expired) notes.push("password expired");
      if (!isRole && noPassword && full && !/auth_socket|unix_socket|AWSAuthentication|authentication_ldap|authentication_kerberos/i.test(text(u.plugin))) notes.push("no password");
      const plugin = text(u.plugin);
      if (!isRole && plugin && !/^(caching_sha2_password|mysql_native_password)$/.test(plugin)) notes.push(plugin);
      return {
        id,
        name,
        host,
        kind: isRole ? "role" : "user",
        canLogin: !isRole && !locked,
        superuser: truthy(u.super_priv),
        attrs: isRole ? {} : { locked, defaultRoles: withDefaults.has(id) },
        connLimit: limit && limit > 0 ? limit : null,
        validUntil: null,
        system: SYSTEM.test(name),
        notes,
        ref: null,
      };
    });
    const me = text(rowsOf(res, "me")[0]?.me) || null;
    // CURRENT_USER() says `user@host`, which is a label, not an id.
    const mine = principals.find((p) => principalLabel(p) === me);
    const createUser = full ? rowsOf(res, "users").find((u) => `${text(u.user)}@${text(u.host)}` === me) : undefined;
    return {
      me,
      canManage: createUser ? truthy(createUser.create_user_priv) || !!mine?.superuser : null,
      principals,
      memberships,
      warnings,
    };
  },

  grantQueries: (p) => [{ key: "grants", sql: `SHOW GRANTS FOR ${ref(p)}` }],

  parseGrants(p, res) {
    const warnings: string[] = [];
    const e = errorOf(res, "grants");
    if (e) warnings.push(`Privileges could not be read: ${e}`);
    const r = res.grants;
    const account = ref(p);
    const grants: GrantRow[] = [];
    if (r?.ok) {
      for (const row of r.rows) {
        const g = parseShowGrant(text(row[0]), account);
        if (g) grants.push(g);
      }
    }
    return { grants, warnings };
  },

  create(spec, all) {
    const account = myAccount(spec.name, spec.host);
    const out: Stmt[] = [];
    if (spec.kind === "role") {
      out.push(stmt(`CREATE ROLE ${account}`));
    } else {
      const tail: string[] = [];
      if (spec.connLimit !== null) {
        if (!Number.isInteger(spec.connLimit) || spec.connLimit < 0) throw new AccessSqlError("The connection limit is a whole number, or empty for no limit.");
        tail.push(`WITH MAX_USER_CONNECTIONS ${spec.connLimit}`);
      }
      if (spec.attrs.locked) tail.push("ACCOUNT LOCK");
      const rest = tail.length ? ` ${tail.join(" ")}` : "";
      const pw = myLiteral(checkSecret(spec.password, "Password"), "The password");
      out.push({ sql: `CREATE USER ${account} IDENTIFIED BY ${pw}${rest}`, display: `CREATE USER ${account} IDENTIFIED BY ${MASK}${rest}` });
    }
    const roles = spec.memberOf.map((id) => all.find((x) => x.id === id)).filter((x): x is Principal => !!x);
    if (roles.length) {
      out.push(stmt(`GRANT ${roles.map(ref).join(", ")} TO ${account}`));
      if (spec.kind === "user" && spec.attrs.defaultRoles !== false) out.push(stmt(`ALTER USER ${account} DEFAULT ROLE ALL`));
    }
    return out;
  },

  alter(p, next) {
    const out: Stmt[] = [];
    if (p.kind !== "user") return out;
    const locked = next.attrs.locked;
    if (locked !== undefined && locked !== !!p.attrs.locked) out.push(stmt(`ALTER USER ${ref(p)} ACCOUNT ${locked ? "LOCK" : "UNLOCK"}`));
    const defaults = next.attrs.defaultRoles;
    if (defaults !== undefined && defaults !== !!p.attrs.defaultRoles) out.push(stmt(`ALTER USER ${ref(p)} DEFAULT ROLE ${defaults ? "ALL" : "NONE"}`));
    if (next.connLimit !== p.connLimit) {
      if (next.connLimit !== null && (!Number.isInteger(next.connLimit) || next.connLimit < 0)) throw new AccessSqlError("The connection limit is a whole number, or empty for no limit.");
      out.push(stmt(`ALTER USER ${ref(p)} WITH MAX_USER_CONNECTIONS ${next.connLimit ?? 0}`));
    }
    return out;
  },

  setPassword: (p, password) => [{ sql: `ALTER USER ${ref(p)} IDENTIFIED BY ${myLiteral(checkSecret(password, "Password"), "The password")}`, display: `ALTER USER ${ref(p)} IDENTIFIED BY ${MASK}` }],
  // The new name is typed; the host stays exactly the account's own.
  rename: (p, newName) => [stmt(`RENAME USER ${ref(p)} TO ${typedName(newName)}@${existingParts(p.name, p.host).host}`)],
  drop: (p) => [stmt(`DROP ${p.kind === "role" ? "ROLE" : "USER"} ${ref(p)}`)],
  grantMembership(role, member, admin) {
    const out = [stmt(`GRANT ${ref(role)} TO ${ref(member)}${admin ? " WITH ADMIN OPTION" : ""}`)];
    // Keep "all roles active at sign-in" true for a user that has it, so the new role is used.
    if (member.kind === "user" && member.attrs.defaultRoles) out.push(stmt(`ALTER USER ${ref(member)} DEFAULT ROLE ALL`));
    return out;
  },
  revokeMembership: (role, member) => [stmt(`REVOKE ${ref(role)} FROM ${ref(member)}`)],

  targets: TARGETS,
  grantPrivileges(p, target, privileges, withGrantOption) {
    const def = TARGETS.find((t) => t.type === target.type);
    if (!def) throw new AccessSqlError("Choose what to grant privileges on.");
    const chosen = checkPrivileges(privileges, def.privileges);
    const privs = (chosen.includes("ALL PRIVILEGES") ? ["ALL PRIVILEGES"] : chosen).join(", ");
    const on =
      target.type === "global"
        ? "*.*"
        : target.type === "database"
          ? `${quoteBacktick(checkName(target.database, "Database", 64))}.*`
          : `${quoteBacktick(checkName(target.database, "Database", 64))}.${quoteBacktick(checkName(target.table, "Table", 64))}`;
    return [stmt(`GRANT ${privs} ON ${on} TO ${ref(p)}${withGrantOption ? " WITH GRANT OPTION" : ""}`)];
  },
};
