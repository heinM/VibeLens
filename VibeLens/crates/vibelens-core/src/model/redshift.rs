//! Amazon Redshift connection and catalog types (through the Redshift Data API). Mirrored in
//! `src/ipc/types.ts`.
//!
//! A Redshift profile holds no secret: every call is SigV4-signed with the AWS identity in
//! [`RedshiftOptions::aws`], and [`RedshiftAuth::Secret`] carries only the ARN of a Secrets
//! Manager secret that the Data API reads on the server side. [`RedshiftAuth::EntraBrowser`] is
//! the one mode that does not use the Data API: it connects to the endpoint itself with a
//! Microsoft Entra access token obtained in the browser.

use serde::{Deserialize, Serialize};

use super::profile::AwsTarget;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RedshiftOptions {
    pub target: RedshiftTarget,
    /// Database statements run in unless a call names another one.
    pub database: String,
    /// Identity that signs every Data API call, and the region of the cluster or workgroup.
    pub aws: AwsTarget,
    /// Required in the file: a missing or unknown kind is rejected rather than defaulted (R9).
    pub auth: RedshiftAuth,
}

/// What the Data API talks to.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RedshiftTarget {
    /// A provisioned cluster, by its cluster identifier.
    Provisioned { cluster_identifier: String },
    /// A Redshift Serverless workgroup, by name.
    Serverless { workgroup_name: String },
}

/// Who the statements run as inside the database.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum RedshiftAuth {
    /// The caller's IAM identity is the database user (`IAM:user` or `IAMR:role`). Needs
    /// `redshift:GetClusterCredentialsWithIAM` (provisioned) or
    /// `redshift-serverless:GetCredentials` (serverless).
    #[default]
    IamIdentity,
    /// Temporary credentials for this database user, through `redshift:GetClusterCredentials`.
    /// Provisioned clusters only.
    DbUser { db_user: String },
    /// The Data API reads this Secrets Manager secret. Only the ARN is stored; it is an
    /// identifier, not a secret.
    Secret { secret_arn: String },
    /// Sign in with Microsoft Entra ID in the browser and connect straight to the cluster or
    /// workgroup endpoint (Redshift native identity provider federation), as the Redshift JDBC
    /// driver's `BrowserAzureOAuth2CredentialsProvider` does. No AWS call is made and the Data
    /// API is not used: [`RedshiftOptions::target`] and [`RedshiftOptions::aws`] are ignored.
    /// The access token is kept in memory only.
    EntraBrowser {
        /// Endpoint host name of the cluster or workgroup (TLS is verified against it).
        host: String,
        #[serde(default = "default_port")]
        port: u16,
        /// Entra tenant id (the driver's `idp_tenant`).
        tenant_id: String,
        /// Application (client) id of the Entra app registered for Redshift.
        client_id: String,
        /// Scope to request, e.g. `api://<client id>/jdbc_login`. `openid` is added.
        scope: String,
        /// Local port the browser is redirected to (`http://localhost:<port>/redshift/`).
        #[serde(default = "default_listen_port")]
        listen_port: u16,
        /// Set when the endpoint is a capitec/pg-proxy in front of Redshift, not Redshift itself.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        pgproxy: Option<RedshiftProxyOptions>,
    },
}

/// A capitec/pg-proxy (PGProxy) in front of Redshift (<https://github.com/capitec/pg-proxy>).
///
/// Without `token_login` the proxy passes Redshift's own identity provider sign-in through, and
/// the session is the same as a direct one. With it the proxy checks the Entra token itself
/// (its `OIDC_AUTH`) and connects to Redshift with its service account.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct RedshiftProxyOptions {
    /// The proxy asks for the token as a cleartext password (over TLS) and validates it. The
    /// Redshift identity provider settings are then left out of the startup message: the proxy
    /// forwards startup settings to Redshift, where they would start a second sign-in.
    pub token_login: bool,
    /// Base URL of the proxy's health listener (`HEALTH_CHECK_ADDR`), e.g.
    /// `http://pgproxy.internal:8080`. When set, Test connection checks `GET /ready` first.
    pub health_url: Option<String>,
    /// PEM file with the CA that signed the proxy's certificate, when it is not in the OS trust
    /// store. TLS is verified either way.
    pub ca_cert_path: Option<String>,
}

fn default_port() -> u16 {
    5439
}

fn default_listen_port() -> u16 {
    7890
}

impl RedshiftAuth {
    /// True when statements go over a direct connection to the endpoint, not the Data API.
    pub fn is_direct(&self) -> bool {
        matches!(self, RedshiftAuth::EntraBrowser { .. })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RedshiftTableRef {
    pub schema: String,
    pub name: String,
    /// `TABLE`, `VIEW`, `EXTERNAL TABLE`, … as Redshift reports it.
    pub kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RedshiftColumn {
    pub name: String,
    pub type_name: String,
    pub nullable: bool,
    pub length: Option<i32>,
    pub precision: Option<i32>,
    pub scale: Option<i32>,
    pub default_value: Option<String>,
}
