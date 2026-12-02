//! Secrets in one encrypted file, unlocked by a [`KeyGuard`] (Touch ID on macOS).
//!
//! The login keychain can only ask for the login password, and asks again for every new build
//! of an app that is not signed with a Developer ID. This vault does not use it: every secret is
//! JSON in one file, encrypted with AES-256-GCM under a random data key. The data key is stored
//! in the same file, wrapped by the guard (a Secure Enclave key that needs Touch ID to use).
//!
//! One unlock per process: the data key stays in memory after the first read or write, so later
//! reads and writes do not ask again. A write always starts from a fresh read of the file, as in
//! [`BundledVault`], so that two running instances do not drop each other's secrets.

use std::collections::HashMap;
use std::fmt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use aws_lc_rs::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use aws_lc_rs::rand::{SecureRandom, SystemRandom};
use base64::Engine;
use secrecy::{ExposeSecret, SecretString};
use serde::{Deserialize, Serialize};
use zeroize::{Zeroize, Zeroizing};

use super::{Bundle, BundledVault};
use crate::error::{CoreError, Result};
use crate::ports::SecretVault;
use crate::profiles::atomic::atomic_write;

/// File name in the app's config directory.
pub const SEALED_FILE: &str = "secrets.sealed";

const VERSION: u32 = 1;
const KEY_LEN: usize = 32;
/// Bound into the encryption, so a blob from another format or purpose does not decrypt.
const AAD: &[u8] = b"vibelens-secrets-v1";
/// After the user cancels the prompt, requests in this window fail without asking again: one
/// connect can read several secrets, and each would otherwise bring the prompt back.
const CANCEL_QUIET: Duration = Duration::from_secs(3);

/// A data key wrapped by a guard, with what the guard needs to unwrap it again.
#[derive(Clone, PartialEq, Eq)]
pub struct Wrapped {
    /// The guard's own key in the form it can be restored from. Not usable off this machine.
    pub guard_key: Vec<u8>,
    pub wrapped_key: Vec<u8>,
}

/// Why an unlock did not give the data key.
#[derive(Debug)]
pub enum UnlockError {
    /// The user dismissed the prompt.
    Cancelled,
    /// The key cannot be used (another machine, a reset Secure Enclave, a damaged file).
    Failed(String),
}

/// Protects the data key. Both calls block.
pub trait KeyGuard: Send + Sync {
    /// Makes a new guard key and wraps `data_key` with it. Does not ask the user anything.
    fn wrap_new(&self, data_key: &[u8]) -> Result<Wrapped>;
    /// Gives the data key back. This is the call that asks the user (Touch ID).
    fn unwrap(&self, wrapped: &Wrapped) -> std::result::Result<Zeroizing<Vec<u8>>, UnlockError>;
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SealedFile {
    version: u32,
    guard_key: String,
    wrapped_key: String,
    nonce: String,
    secrets: String,
}

struct Unlocked {
    wrapped: Wrapped,
    key: Zeroizing<Vec<u8>>,
}

#[derive(Default)]
struct State {
    unlocked: Option<Unlocked>,
    cache: Option<Bundle>,
    cancelled_at: Option<Instant>,
}

/// See the module docs.
pub struct SealedVault {
    path: PathBuf,
    guard: Arc<dyn KeyGuard>,
    /// Where secrets were kept before. Copied into the file when the file is first made.
    legacy: Option<BundledVault>,
    state: tokio::sync::Mutex<State>,
}

impl fmt::Debug for SealedVault {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealedVault").finish_non_exhaustive()
    }
}

fn b64() -> base64::engine::GeneralPurpose {
    base64::engine::general_purpose::STANDARD
}

fn damaged(path: &Path) -> CoreError {
    CoreError::Vault(format!(
        "the saved secrets file is damaged ({})",
        path.display()
    ))
}

fn aead(key: &[u8]) -> Result<LessSafeKey> {
    UnboundKey::new(&AES_256_GCM, key)
        .map(LessSafeKey::new)
        .map_err(|_| CoreError::Vault("the secrets key has an unexpected length".into()))
}

impl SealedVault {
    pub fn new(path: PathBuf, guard: Arc<dyn KeyGuard>, legacy: Option<BundledVault>) -> Self {
        Self {
            path,
            guard,
            legacy,
            state: tokio::sync::Mutex::new(State::default()),
        }
    }

    async fn read_file(&self) -> Result<Option<SealedFile>> {
        let bytes = match tokio::fs::read(&self.path).await {
            Ok(b) => b,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        };
        let file: SealedFile = serde_json::from_slice(&bytes).map_err(|_| damaged(&self.path))?;
        if file.version != VERSION {
            return Err(CoreError::Vault(format!(
                "the saved secrets file was written by a newer version of VibeLens ({})",
                self.path.display()
            )));
        }
        Ok(Some(file))
    }

    async fn write_file(&self, unlocked: &Unlocked, bundle: &Bundle) -> Result<()> {
        let mut data = Zeroizing::new(
            serde_json::to_vec(&bundle.0)
                .map_err(|_| CoreError::Vault("could not encode secrets".into()))?,
        );
        let mut nonce = [0u8; NONCE_LEN];
        SystemRandom::new()
            .fill(&mut nonce)
            .map_err(|_| CoreError::Vault("no random numbers available".into()))?;
        aead(&unlocked.key)?
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key(nonce),
                Aad::from(AAD),
                &mut *data,
            )
            .map_err(|_| CoreError::Vault("could not encrypt secrets".into()))?;
        let file = SealedFile {
            version: VERSION,
            guard_key: b64().encode(&unlocked.wrapped.guard_key),
            wrapped_key: b64().encode(&unlocked.wrapped.wrapped_key),
            nonce: b64().encode(nonce),
            secrets: b64().encode(&*data),
        };
        let json = serde_json::to_vec(&file)
            .map_err(|_| CoreError::Vault("could not encode secrets".into()))?;
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || atomic_write(&path, &json, true))
            .await
            .map_err(|e| CoreError::Vault(format!("secrets file task failed: {e}")))?
    }

    /// Asks the guard for the data key (the Touch ID prompt).
    async fn unlock(&self, state: &mut State, wrapped: Wrapped) -> Result<()> {
        if state
            .cancelled_at
            .is_some_and(|at| at.elapsed() < CANCEL_QUIET)
        {
            return Err(cancelled());
        }
        let guard = self.guard.clone();
        let for_guard = wrapped.clone();
        let outcome = tokio::task::spawn_blocking(move || guard.unwrap(&for_guard))
            .await
            .map_err(|e| CoreError::Vault(format!("unlock task failed: {e}")))?;
        match outcome {
            Ok(key) => {
                state.cancelled_at = None;
                state.unlocked = Some(Unlocked { wrapped, key });
                Ok(())
            }
            Err(UnlockError::Cancelled) => {
                state.cancelled_at = Some(Instant::now());
                Err(cancelled())
            }
            Err(UnlockError::Failed(why)) => Err(CoreError::Vault(format!(
                "saved secrets could not be unlocked on this Mac ({why}). If this keeps \
                 happening, quit VibeLens, delete {} and save the passwords again",
                self.path.display()
            ))),
        }
    }

    /// Makes the file: a new data key under a new guard key, holding what the old store had.
    async fn create(&self, state: &mut State) -> Result<Bundle> {
        let bundle = match &self.legacy {
            Some(legacy) => Bundle(legacy.export().await?),
            None => Bundle::default(),
        };
        let mut key = Zeroizing::new(vec![0u8; KEY_LEN]);
        SystemRandom::new()
            .fill(&mut key)
            .map_err(|_| CoreError::Vault("no random numbers available".into()))?;
        let guard = self.guard.clone();
        let for_guard = key.clone();
        let wrapped = tokio::task::spawn_blocking(move || guard.wrap_new(&for_guard))
            .await
            .map_err(|e| CoreError::Vault(format!("key task failed: {e}")))??;
        let unlocked = Unlocked { wrapped, key };
        self.write_file(&unlocked, &bundle).await?;
        state.unlocked = Some(unlocked);
        Ok(bundle)
    }

    /// The secrets as they are on disk now, unlocking or creating the file as needed.
    async fn load(&self, state: &mut State) -> Result<Bundle> {
        let Some(file) = self.read_file().await? else {
            return self.create(state).await;
        };
        let decode = |s: &str| b64().decode(s).map_err(|_| damaged(&self.path));
        let wrapped = Wrapped {
            guard_key: decode(&file.guard_key)?,
            wrapped_key: decode(&file.wrapped_key)?,
        };
        // Another instance may have made the file again under a new key.
        if state.unlocked.as_ref().map(|u| &u.wrapped) != Some(&wrapped) {
            state.unlocked = None;
            self.unlock(state, wrapped).await?;
        }
        let key = &state.unlocked.as_ref().expect("unlocked above").key;
        let nonce = Nonce::try_assume_unique_for_key(&decode(&file.nonce)?)
            .map_err(|_| damaged(&self.path))?;
        let mut data = Zeroizing::new(decode(&file.secrets)?);
        let plain = aead(key)?
            .open_in_place(nonce, Aad::from(AAD), &mut data)
            .map_err(|_| damaged(&self.path))?;
        // Not formatted: serde errors can quote the input, which is the secrets.
        let bundle = serde_json::from_slice::<HashMap<String, String>>(plain)
            .map(Bundle)
            .map_err(|_| damaged(&self.path));
        plain.zeroize();
        bundle
    }

    async fn store(&self, state: &mut State, bundle: Bundle) -> Result<()> {
        let unlocked = state.unlocked.as_ref().expect("load unlocks");
        self.write_file(unlocked, &bundle).await?;
        state.cache = Some(bundle);
        Ok(())
    }
}

fn cancelled() -> CoreError {
    CoreError::Vault(
        "the unlock was cancelled, so saved passwords stay locked. Try again to unlock them".into(),
    )
}

#[async_trait]
impl SecretVault for SealedVault {
    async fn get(&self, key: &str) -> Result<Option<SecretString>> {
        let mut state = self.state.lock().await;
        if state.cache.is_none() {
            let bundle = self.load(&mut state).await?;
            state.cache = Some(bundle);
        }
        Ok(state
            .cache
            .as_ref()
            .and_then(|bundle| bundle.0.get(key))
            .map(|value| SecretString::from(value.clone())))
    }

    async fn set(&self, key: &str, value: &SecretString) -> Result<()> {
        let mut state = self.state.lock().await;
        let mut bundle = self.load(&mut state).await?;
        bundle
            .0
            .insert(key.to_string(), value.expose_secret().to_string());
        self.store(&mut state, bundle).await
    }

    async fn delete(&self, key: &str) -> Result<()> {
        let mut state = self.state.lock().await;
        let mut bundle = self.load(&mut state).await?;
        if bundle.0.remove(key).is_some() {
            self.store(&mut state, bundle).await
        } else {
            state.cache = Some(bundle);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use keyring_core::api::CredentialStore;

    use super::*;
    use crate::model::vault_keys;
    use crate::vault::KeychainVault;

    /// XORs with a fixed pad. Counts unlocks and can be told to refuse them.
    #[derive(Default)]
    struct FakeGuard {
        unlocks: AtomicUsize,
        refuse: Mutex<Option<fn() -> UnlockError>>,
    }

    fn xor(data: &[u8]) -> Vec<u8> {
        data.iter().map(|b| b ^ 0x5a).collect()
    }

    impl KeyGuard for FakeGuard {
        fn wrap_new(&self, data_key: &[u8]) -> Result<Wrapped> {
            Ok(Wrapped {
                guard_key: uuid::Uuid::new_v4().as_bytes().to_vec(),
                wrapped_key: xor(data_key),
            })
        }
        fn unwrap(
            &self,
            wrapped: &Wrapped,
        ) -> std::result::Result<Zeroizing<Vec<u8>>, UnlockError> {
            self.unlocks.fetch_add(1, Ordering::SeqCst);
            match *self.refuse.lock().unwrap() {
                Some(why) => Err(why()),
                None => Ok(Zeroizing::new(xor(&wrapped.wrapped_key))),
            }
        }
    }

    fn secret(s: &str) -> SecretString {
        SecretString::from(s.to_string())
    }

    fn vault(dir: &Path, guard: &Arc<FakeGuard>) -> SealedVault {
        SealedVault::new(dir.join(SEALED_FILE), guard.clone(), None)
    }

    #[tokio::test]
    async fn round_trips_and_never_writes_a_secret_in_the_clear() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        let v = vault(dir.path(), &guard);
        assert!(v.get("a").await.unwrap().is_none());
        v.set("a", &secret("hunter2-plain")).await.unwrap();
        v.set("b", &secret("two")).await.unwrap();
        assert_eq!(
            v.get("a").await.unwrap().unwrap().expose_secret(),
            "hunter2-plain"
        );
        v.delete("b").await.unwrap();
        v.delete("b").await.unwrap(); // deleting a missing entry is Ok
        assert!(v.get("b").await.unwrap().is_none());

        let on_disk = std::fs::read_to_string(dir.path().join(SEALED_FILE)).unwrap();
        assert!(!on_disk.contains("hunter2-plain"));
        assert!(
            !on_disk.contains(&b64().encode("hunter2-plain")),
            "not merely encoded"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(SEALED_FILE))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(
            guard.unlocks.load(Ordering::SeqCst),
            0,
            "the process that made the file never has to unlock it"
        );
    }

    #[tokio::test]
    async fn a_new_process_unlocks_once_for_any_number_of_reads_and_writes() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        vault(dir.path(), &guard)
            .set("a", &secret("one"))
            .await
            .unwrap();

        let v = vault(dir.path(), &guard);
        assert_eq!(v.get("a").await.unwrap().unwrap().expose_secret(), "one");
        v.set("b", &secret("two")).await.unwrap();
        v.delete("a").await.unwrap();
        assert_eq!(v.get("b").await.unwrap().unwrap().expose_secret(), "two");
        assert_eq!(guard.unlocks.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn a_cancelled_unlock_fails_without_asking_again_at_once_and_loses_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        vault(dir.path(), &guard)
            .set("a", &secret("one"))
            .await
            .unwrap();

        let v = vault(dir.path(), &guard);
        *guard.refuse.lock().unwrap() = Some(|| UnlockError::Cancelled);
        let err = v.get("a").await.unwrap_err().to_string();
        assert!(err.contains("cancelled"), "{err}");
        assert!(v.set("b", &secret("two")).await.is_err());
        assert_eq!(
            guard.unlocks.load(Ordering::SeqCst),
            1,
            "the second request did not bring the prompt back"
        );

        *guard.refuse.lock().unwrap() = None;
        v.state.lock().await.cancelled_at = None;
        assert_eq!(v.get("a").await.unwrap().unwrap().expose_secret(), "one");
    }

    #[tokio::test]
    async fn a_key_that_cannot_be_used_is_an_error_that_keeps_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        vault(dir.path(), &guard)
            .set("a", &secret("one"))
            .await
            .unwrap();
        let before = std::fs::read(dir.path().join(SEALED_FILE)).unwrap();

        let v = vault(dir.path(), &guard);
        *guard.refuse.lock().unwrap() = Some(|| UnlockError::Failed("no such key".into()));
        let err = v.set("b", &secret("two")).await.unwrap_err().to_string();
        assert!(err.contains("could not be unlocked"), "{err}");
        assert!(err.contains(SEALED_FILE), "{err}");
        assert_eq!(std::fs::read(dir.path().join(SEALED_FILE)).unwrap(), before);
    }

    #[tokio::test]
    async fn a_changed_or_damaged_file_is_refused_and_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        let path = dir.path().join(SEALED_FILE);
        vault(dir.path(), &guard)
            .set("a", &secret("one"))
            .await
            .unwrap();

        let mut file: serde_json::Value =
            serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        let mut bytes = b64().decode(file["secrets"].as_str().unwrap()).unwrap();
        bytes[0] ^= 1;
        file["secrets"] = b64().encode(&bytes).into();
        std::fs::write(&path, serde_json::to_vec(&file).unwrap()).unwrap();
        let tampered = std::fs::read(&path).unwrap();

        let v = vault(dir.path(), &guard);
        assert!(v.get("a").await.is_err());
        assert!(v.set("b", &secret("two")).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), tampered);

        std::fs::write(&path, b"not json hunter2").unwrap();
        let err = vault(dir.path(), &guard).get("a").await.unwrap_err();
        assert!(!err.to_string().contains("hunter2"), "{err}");
    }

    #[tokio::test]
    async fn writes_keep_another_instances_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        let first = vault(dir.path(), &guard);
        assert!(first.get("loaded").await.unwrap().is_none());
        let second = vault(dir.path(), &guard);

        second.set("theirs", &secret("kept")).await.unwrap();
        first.set("mine", &secret("x")).await.unwrap();

        let fresh = vault(dir.path(), &guard);
        assert_eq!(
            fresh.get("theirs").await.unwrap().unwrap().expose_secret(),
            "kept"
        );
        assert_eq!(
            fresh.get("mine").await.unwrap().unwrap().expose_secret(),
            "x"
        );
    }

    #[tokio::test]
    async fn copies_the_keychain_secrets_once_and_leaves_them_there() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        let store: Arc<CredentialStore> = keyring_core::mock::Store::new().unwrap();
        let keychain = || BundledVault::new(KeychainVault::with_store(store.clone()));
        keychain().set("old", &secret("hunter2")).await.unwrap();

        let path = dir.path().join(SEALED_FILE);
        let v = SealedVault::new(path.clone(), guard.clone(), Some(keychain()));
        assert_eq!(
            v.get("old").await.unwrap().unwrap().expose_secret(),
            "hunter2"
        );
        assert!(
            store
                .build(vault_keys::SERVICE, vault_keys::BUNDLE, None)
                .unwrap()
                .get_password()
                .is_ok(),
            "an older version of the app can still read its secrets"
        );

        // Later changes in the keychain are not picked up: the file is the store from now on.
        keychain().set("later", &secret("x")).await.unwrap();
        let again = SealedVault::new(path, guard.clone(), Some(keychain()));
        assert!(again.get("later").await.unwrap().is_none());
        assert!(again.get("old").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn an_unreadable_keychain_stops_the_file_from_being_made() {
        let dir = tempfile::tempdir().unwrap();
        let guard = Arc::new(FakeGuard::default());
        let store: Arc<CredentialStore> = keyring_core::mock::Store::new().unwrap();
        store
            .build(vault_keys::SERVICE, vault_keys::BUNDLE, None)
            .unwrap()
            .set_password("not json")
            .unwrap();
        let legacy = BundledVault::new(KeychainVault::with_store(store));

        let path = dir.path().join(SEALED_FILE);
        let v = SealedVault::new(path.clone(), guard, Some(legacy));
        assert!(v.set("a", &secret("x")).await.is_err());
        assert!(!path.exists(), "the copy is tried again next time");
    }
}
