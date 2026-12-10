import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GrantDialog, MembershipDialog, PasswordDialog, PrincipalDialog, RenameDialog, ReviewSqlDialog } from "../AccessDialogs";
import { stmt, type Principal } from "../accessModel";
import { mysqlAccess } from "../mysqlAccess";
import { pgAccess } from "../pgAccess";
import { redshiftAccess } from "../redshiftAccess";

const principal = (over: Partial<Principal>): Principal => ({ id: "app", name: "app", host: null, kind: "user", canLogin: true, superuser: false, attrs: { login: true, inherit: true }, connLimit: 5, validUntil: null, system: false, notes: [], ref: "16384", ...over });
const noop = () => undefined;

describe("Roles & access dialogs", () => {
  const app = principal({});
  const readers = principal({ id: "readers", name: "readers", kind: "role", canLogin: false });

  it("offers what each engine has when creating", () => {
    const pg = renderToStaticMarkup(<PrincipalDialog dialect={pgAccess} kind="user" editing={null} all={[app, readers]} onSubmit={noop} onClose={noop} />);
    expect(pg).toContain("New user");
    expect(pg).toContain("Bypass row security");
    expect(pg).toContain("Password valid until");
    expect(pg).toContain("Member of");
    // Whether it can sign in is the kind that was chosen, not a switch.
    expect(pg).not.toContain("Can sign in");

    const my = renderToStaticMarkup(<PrincipalDialog dialect={mysqlAccess} kind="user" editing={null} all={[]} onSubmit={noop} onClose={noop} />);
    expect(my).toContain("Host");
    expect(my).toContain("Roles active at sign-in");
    expect(my).not.toContain("Password valid until");

    const group = renderToStaticMarkup(<PrincipalDialog dialect={redshiftAccess} kind="group" editing={null} all={[]} onSubmit={noop} onClose={noop} />);
    expect(group).toContain("New group");
    expect(group).not.toContain("Password");
    expect(group).not.toContain("Connection limit");
  });

  it("edits without asking for a name or password again", () => {
    const html = renderToStaticMarkup(<PrincipalDialog dialect={pgAccess} kind="user" editing={app} all={[app, readers]} onSubmit={noop} onClose={noop} />);
    expect(html).toContain("Edit app");
    expect(html).toContain("Can sign in");
    expect(html).toContain('value="5"');
    expect(html).not.toContain('type="password"');
  });

  it("renders the smaller dialogs", () => {
    expect(renderToStaticMarkup(<PasswordDialog dialect={pgAccess} principal={app} onSubmit={noop} onClose={noop} />)).toContain("Set password of app");
    expect(renderToStaticMarkup(<RenameDialog dialect={pgAccess} principal={app} onSubmit={noop} onClose={noop} />)).toContain("clears an MD5 password");
    expect(renderToStaticMarkup(<MembershipDialog dialect={pgAccess} principal={app} mode="memberOf" candidates={[readers]} onSubmit={noop} onClose={noop} />)).toContain("readers");
    expect(renderToStaticMarkup(<MembershipDialog dialect={pgAccess} principal={app} mode="members" candidates={[]} onSubmit={noop} onClose={noop} />)).toContain("nothing left to add");
    const grant = renderToStaticMarkup(<GrantDialog dialect={redshiftAccess} principal={readers} database="sales" onSubmit={noop} onClose={noop} />);
    expect(grant).toContain('value="sales"');
    expect(grant).toContain("TEMPORARY");
    expect(grant).not.toContain("With grant option");
  });

  it("reviews the statements with the password masked and says what a failure left behind", () => {
    const stmts = pgAccess.create({ kind: "user", name: "svc", host: "%", password: "hunter2", attrs: {}, connLimit: null, validUntil: "", memberOf: ["readers"] }, [readers]);
    const props = { title: "Create user svc", stmts, danger: false, note: null, applying: false, environment: "prod" as const, onApply: noop, onClose: noop, onOpenInSql: noop };
    const html = renderToStaticMarkup(<ReviewSqlDialog {...props} transactional error={null} failedIndex={null} />);
    expect(html).not.toContain("hunter2");
    expect(html).toContain("••••••••");
    expect(html).toContain("Run 2 statements");
    expect(html).toContain("one transaction");
    expect(html).toContain("production connection");
    const failed = renderToStaticMarkup(<ReviewSqlDialog {...props} transactional={false} error={{ code: "database", message: "role does not exist" }} failedIndex={1} />);
    expect(failed).toContain("Statements before the marked one were applied");
    expect(failed).not.toContain("hunter2");
  });

  it("shows hidden characters in names spelled out", () => {
    const stmts = [stmt('DROP ROLE "ana\u202Egpj.exe"')];
    const html = renderToStaticMarkup(<ReviewSqlDialog title={"Drop role ana\u202Egpj.exe"} stmts={stmts} danger note={null} transactional applying={false} error={null} failedIndex={null} environment={null} onApply={noop} onClose={noop} onOpenInSql={noop} />);
    expect(html).not.toContain("\u202E");
    expect(html).toContain("ana\\u{202E}gpj.exe");
    expect(stmts[0].sql).toContain("\u202E");
  });
});
