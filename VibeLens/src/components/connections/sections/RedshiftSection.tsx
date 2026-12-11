import { useId } from "react";
import type { RedshiftAuth, RedshiftTarget } from "../../../ipc/types";
import { cn } from "../../../lib/cn";
import { Input } from "../../ui";
import { FormField, Notice, SegmentedControl, Switch, invalidRing } from "../../ui/formKit";
import { AwsIdentityPicker } from "../AwsIdentityPicker";
import { regionAfterArnEdit } from "../icebergForm";
import { authAllowed, blankRedshiftAuth, blankTarget, parseEndpoint, type EntraAuth } from "../redshiftForm";
import { Group } from "./IcebergShared";
import type { SectionProps } from "./types";

const mono = (invalid: boolean) => cn("font-mono", invalid && invalidRing);
/** Digits typed into a port field, as a number (0 while it is empty, which validation reports). */
const portValue = (text: string): number => Number(text.replace(/\D/g, "").slice(0, 5)) || 0;

type Via = "dataApi" | "direct";
const VIA_OPTIONS: { value: Via; label: string }[] = [
  { value: "dataApi", label: "Data API (AWS IAM)" },
  { value: "direct", label: "Direct (Microsoft Entra)" },
];

/**
 * Replaces Authentication, Network and TLS for Redshift: which cluster or workgroup, which database,
 * the AWS identity that signs Data API calls and how that identity becomes a database user.
 */
export function RedshiftSection({ profile, patchRedshift, err }: SectionProps) {
  const uid = useId();
  const o = profile.redshift;
  if (!o) return null;
  const t = o.target;
  const a = o.auth;
  const setTarget = (target: RedshiftTarget) => patchRedshift((x) => ({ ...x, target }));
  const setAuth = (auth: RedshiftAuth) => patchRedshift((x) => ({ ...x, auth }));
  const scoped = (f: string) => err(`rs.${f}`);
  const via: Via = a.kind === "entraBrowser" ? "direct" : "dataApi";
  const setVia = (v: Via) => {
    if (v !== via) setAuth(v === "direct" ? blankRedshiftAuth("entraBrowser", a) : { kind: "iamIdentity" });
  };
  const viaPicker = (
    <Group title="Connect through" description="The Data API needs redshift-data permissions on an AWS identity. A direct connection needs a network path to the endpoint and signs in with Microsoft Entra, like the Redshift JDBC driver's browser sign-in.">
      <SegmentedControl<Via> ariaLabel="How to reach Redshift" value={via} onChange={setVia} options={VIA_OPTIONS} />
    </Group>
  );

  if (a.kind === "entraBrowser") {
    const setEntra = (next: Partial<EntraAuth>) => patchRedshift((x) => (x.auth.kind === "entraBrowser" ? { ...x, auth: { ...x.auth, ...next } } : x));
    const px = a.pgproxy ?? null;
    // A pasted JDBC URL or host:port/database fills the port and database too.
    const setHost = (text: string) => {
      const parsed = parseEndpoint(text);
      if (!parsed) return setEntra({ host: text });
      patchRedshift((x) => (x.auth.kind === "entraBrowser" ? { ...x, database: parsed.database ?? x.database, auth: { ...x.auth, host: parsed.host, port: parsed.port ?? x.auth.port } } : x));
    };
    return (
      <div className="space-y-5">
        {viaPicker}
        <Group title="Warehouse" description="The endpoint of the cluster or workgroup, and the database statements run in.">
          <FormField label="Endpoint host" htmlFor={`${uid}-host`} error={err("rs.host")} hint="The endpoint from the Redshift console. Pasting a JDBC URL fills the port and database too.">
            <Input id={`${uid}-host`} data-autofocus value={a.host} spellCheck={false} autoComplete="off" placeholder="analytics.abc123xyz.eu-west-1.redshift.amazonaws.com" className={mono(!!err("rs.host"))} onChange={(e) => setHost(e.target.value)} />
          </FormField>
          <div className="grid gap-3 sm:grid-cols-[minmax(0,8rem)_minmax(0,12rem)]">
            <FormField label="Port" htmlFor={`${uid}-port`} error={err("rs.port")}>
              <Input id={`${uid}-port`} value={a.port ? String(a.port) : ""} inputMode="numeric" spellCheck={false} autoComplete="off" placeholder="5439" className={mono(!!err("rs.port"))} onChange={(e) => setEntra({ port: portValue(e.target.value) })} />
            </FormField>
            <FormField label="Database" htmlFor={`${uid}-db`} error={err("rs.database")}>
              <Input id={`${uid}-db`} value={o.database} spellCheck={false} autoComplete="off" placeholder="dev" className={mono(!!err("rs.database"))} onChange={(e) => patchRedshift((x) => ({ ...x, database: e.target.value }))} />
            </FormField>
          </div>
        </Group>

        <Group title="Microsoft Entra sign-in" description="The Entra application your organisation registered for Redshift. These are the same values as the JDBC driver's idp_tenant, client_id, scope and listen_port.">
          <div className="grid gap-3 sm:grid-cols-2">
            <FormField label="Tenant ID" htmlFor={`${uid}-tenant`} error={err("rs.tenantId")} hint="idp_tenant">
              <Input id={`${uid}-tenant`} value={a.tenantId} spellCheck={false} autoComplete="off" placeholder="00000000-0000-0000-0000-000000000000" className={mono(!!err("rs.tenantId"))} onChange={(e) => setEntra({ tenantId: e.target.value })} />
            </FormField>
            <FormField label="Client ID" htmlFor={`${uid}-client`} error={err("rs.clientId")} hint="client_id">
              <Input id={`${uid}-client`} value={a.clientId} spellCheck={false} autoComplete="off" placeholder="00000000-0000-0000-0000-000000000000" className={mono(!!err("rs.clientId"))} onChange={(e) => setEntra({ clientId: e.target.value })} />
            </FormField>
          </div>
          <div className="grid gap-3 sm:grid-cols-[1fr_minmax(0,8rem)]">
            <FormField label="Scope" htmlFor={`${uid}-scope`} error={err("rs.scope")} hint="scope">
              <Input id={`${uid}-scope`} value={a.scope} spellCheck={false} autoComplete="off" placeholder="api://<client id>/jdbc_login" className={mono(!!err("rs.scope"))} onChange={(e) => setEntra({ scope: e.target.value })} />
            </FormField>
            <FormField label="Redirect port" htmlFor={`${uid}-listen`} error={err("rs.listenPort")} hint="listen_port">
              <Input id={`${uid}-listen`} value={a.listenPort ? String(a.listenPort) : ""} inputMode="numeric" spellCheck={false} autoComplete="off" placeholder="7890" className={mono(!!err("rs.listenPort"))} onChange={(e) => setEntra({ listenPort: portValue(e.target.value) })} />
            </FormField>
          </div>
        </Group>

        <div className="space-y-3 rounded-md border border-border p-3">
          <Switch
            checked={!!px}
            onChange={(on) => setEntra({ pgproxy: on ? { tokenLogin: false, healthUrl: null, caCertPath: null } : null })}
            label="Connects through PGProxy"
            description="The endpoint above is a capitec/pg-proxy in front of Redshift (query analysis, blocking, data masking), not the cluster itself."
          />
          {px && (
            <div className="space-y-3 pl-1">
              <Switch
                checked={px.tokenLogin}
                onChange={(tokenLogin) => setEntra({ pgproxy: { ...px, tokenLogin } })}
                label="The proxy checks the token"
                description="On when the proxy has OIDC_AUTH enabled: it validates your Entra token and connects to Redshift with its own service account. Off when it passes Redshift's own sign-in through, so you are yourself inside Redshift."
              />
              <FormField label="Health URL" htmlFor={`${uid}-hu`} optional error={err("rs.pgproxy.healthUrl")} hint="The proxy's HEALTH_CHECK_ADDR (port 8080 by default). Test connection then checks GET /ready first.">
                <Input id={`${uid}-hu`} value={px.healthUrl ?? ""} spellCheck={false} autoComplete="off" placeholder="http://pgproxy.internal:8080" className={mono(!!err("rs.pgproxy.healthUrl"))} onChange={(e) => setEntra({ pgproxy: { ...px, healthUrl: e.target.value } })} />
              </FormField>
              <FormField label="CA certificate file" htmlFor={`${uid}-ca`} optional hint="PEM file of the CA that signed the proxy's certificate, when it is not in this computer's trust store. TLS is always verified.">
                <Input id={`${uid}-ca`} value={px.caCertPath ?? ""} spellCheck={false} autoComplete="off" placeholder="/path/to/internal-ca.pem" className="font-mono" onChange={(e) => setEntra({ pgproxy: { ...px, caCertPath: e.target.value } })} />
              </FormField>
              <p className="text-[12px] leading-snug text-muted">
                {px.tokenLogin ? "Use the scope whose audience the proxy expects (its OIDC_AUDIENCE). " : ""}
                Queries the proxy blocks come back as errors with its reason. In shunt mode it refuses writes; VibeLens never sends BEGIN, COMMIT or ROLLBACK to Redshift, so transaction blocking does not affect it.
              </p>
            </div>
          )}
        </div>

        <Notice tone="info">
          <span className="block font-medium text-fg">Direct connection, signed in with Microsoft Entra</span>
          <span className="mt-0.5 block">
            Connecting opens the Microsoft sign-in in your browser; it comes back to <span className="font-mono">http://localhost:{a.listenPort || 7890}/redshift/</span>, so close any other tool that is signing in on that port. The access token
            is kept in memory only and is sent to this endpoint alone, over verified TLS. This computer needs a network path to the endpoint (VPN or a publicly accessible cluster). Each statement commits on its own (BEGIN, COMMIT and
            ROLLBACK are refused). No AWS permission is used.
          </span>
        </Notice>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {viaPicker}
      <Group title="Warehouse" description="The provisioned cluster or Serverless workgroup, and the database statements run in.">
        <SegmentedControl<RedshiftTarget["kind"]>
          ariaLabel="Redshift deployment"
          value={t.kind}
          onChange={(k) => setTarget(blankTarget(k, t))}
          options={[
            { value: "provisioned", label: "Provisioned cluster" },
            { value: "serverless", label: "Serverless workgroup" },
          ]}
        />
        <div className="grid gap-3 sm:grid-cols-[1fr_minmax(0,12rem)]">
          {t.kind === "provisioned" ? (
            <FormField label="Cluster identifier" htmlFor={`${uid}-cluster`} error={err("rs.clusterIdentifier")} hint="The name in the Redshift console, not the endpoint.">
              <Input id={`${uid}-cluster`} data-autofocus value={t.clusterIdentifier} spellCheck={false} autoComplete="off" placeholder="analytics-cluster" className={mono(!!err("rs.clusterIdentifier"))} onChange={(e) => setTarget({ ...t, clusterIdentifier: e.target.value })} />
            </FormField>
          ) : (
            <FormField label="Workgroup" htmlFor={`${uid}-wg`} error={err("rs.workgroupName")} hint="The Serverless workgroup name, not the endpoint.">
              <Input id={`${uid}-wg`} data-autofocus value={t.workgroupName} spellCheck={false} autoComplete="off" placeholder="analytics" className={mono(!!err("rs.workgroupName"))} onChange={(e) => setTarget({ ...t, workgroupName: e.target.value })} />
            </FormField>
          )}
          <FormField label="Database" htmlFor={`${uid}-db`} error={err("rs.database")}>
            <Input id={`${uid}-db`} value={o.database} spellCheck={false} autoComplete="off" placeholder="dev" className={mono(!!err("rs.database"))} onChange={(e) => patchRedshift((x) => ({ ...x, database: e.target.value }))} />
          </FormField>
        </div>
      </Group>

      <Group title="AWS identity" description="Signs every Data API call. Nothing else is stored: there is no database password on this computer.">
        <AwsIdentityPicker idPrefix={`${uid}-aws`} target={o.aws} err={scoped} onChange={(aws) => patchRedshift((x) => ({ ...x, aws }))} regionHint="Region of the cluster or workgroup." />
      </Group>

      <Group title="Sign-in" description="Which database user the statements run as inside Redshift.">
        <SegmentedControl<RedshiftAuth["kind"]>
          ariaLabel="Redshift sign-in"
          value={a.kind}
          onChange={(k) => setAuth(blankRedshiftAuth(k, a))}
          options={[
            { value: "iamIdentity", label: "IAM identity" },
            { value: "dbUser", label: "Database user", disabled: !authAllowed("dbUser", t.kind), title: authAllowed("dbUser", t.kind) ? undefined : "Provisioned clusters only" },
            { value: "secret", label: "Secrets Manager" },
          ]}
        />
        {a.kind === "iamIdentity" && (
          <p className="text-[12px] leading-snug text-muted">
            Your IAM identity is the database user (<span className="font-mono">IAM:user</span> or <span className="font-mono">IAMR:role</span>). Needs{" "}
            <span className="font-mono">{t.kind === "provisioned" ? "redshift:GetClusterCredentialsWithIAM" : "redshift-serverless:GetCredentials"}</span>.
          </p>
        )}
        {a.kind === "dbUser" && (
          <FormField label="Database user" htmlFor={`${uid}-dbuser`} error={err("rs.dbUser")} hint="The Data API fetches temporary credentials for this user. Needs redshift:GetClusterCredentials scoped to it.">
            <Input id={`${uid}-dbuser`} value={a.dbUser} spellCheck={false} autoComplete="off" placeholder="analyst" className={cn("max-w-72", mono(!!err("rs.dbUser")))} onChange={(e) => setAuth({ ...a, dbUser: e.target.value })} />
          </FormField>
        )}
        {a.kind === "secret" && (
          <FormField label="Secret ARN" htmlFor={`${uid}-arn`} error={err("rs.secretArn")} hint="The Data API reads the user name and password from this secret. VibeLens only passes the ARN and never sees the password.">
            <Input
              id={`${uid}-arn`}
              value={a.secretArn}
              spellCheck={false}
              autoComplete="off"
              placeholder="arn:aws:secretsmanager:eu-west-1:123456789012:secret:redshift-analyst-AbCdEf"
              className={mono(!!err("rs.secretArn"))}
              onChange={(e) => {
                const secretArn = e.target.value;
                patchRedshift((x) => ({ ...x, auth: { kind: "secret", secretArn }, aws: { ...x.aws, region: regionAfterArnEdit(x.aws.region, x.auth.kind === "secret" ? x.auth.secretArn : "", secretArn) } }));
              }}
            />
          </FormField>
        )}
        {t.kind === "serverless" && <p className="text-[11.5px] leading-snug text-muted">A named database user works with provisioned clusters only.</p>}
      </Group>

      <Notice tone="info">
        <span className="block font-medium text-fg">Through the Redshift Data API</span>
        <span className="mt-0.5 block">
          Calls go to the AWS API in this region over HTTPS, so a cluster in a private subnet needs no tunnel or VPN. Each statement commits on its own (BEGIN, COMMIT and ROLLBACK are
          refused), results are limited to 100 MB per statement, and a statement runs for at most 24 hours. The identity needs the <span className="font-mono">redshift-data:*</span>{" "}
          permissions it uses (ExecuteStatement, DescribeStatement, GetStatementResult, CancelStatement, ListDatabases, ListSchemas, ListTables, DescribeTable) plus{" "}
          <span className="font-mono">{a.kind === "dbUser" ? "redshift:GetClusterCredentials" : a.kind === "secret" ? "secretsmanager:GetSecretValue" : t.kind === "provisioned" ? "redshift:GetClusterCredentialsWithIAM" : "redshift-serverless:GetCredentials"}</span>
          {a.kind === "secret" ? " on the secret" : ""}.
        </span>
      </Notice>
    </div>
  );
}
