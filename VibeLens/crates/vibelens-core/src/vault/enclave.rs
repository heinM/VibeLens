//! The macOS [`KeyGuard`]: a Secure Enclave key that needs Touch ID to use.
//!
//! The key never enters the keychain. The Secure Enclave hands out an opaque blob that only
//! this Mac's enclave can turn back into the key (what CryptoKit calls `dataRepresentation`),
//! and that blob is stored next to the wrapped data key. So no keychain entitlement is needed,
//! and the key does not depend on the app's code signature: a new build of the app can use it.
//!
//! Access control is "user presence": Touch ID or Apple Watch, with the login password as the
//! system's own fallback (lid closed, wet finger, too many failed tries).
//!
//! The blob in the file is not trusted to carry that access control: a process running as the
//! user could write a file whose key it made without it. Security.framework has no public call
//! that reads the flags back from a restored key (the key's `kSecAttrAccessControl` is opaque),
//! so [`SecureEnclave::unwrap`] tests the key instead: it first tries to use it with a context
//! that may not interact with the user, and refuses the file if that works.

use std::ffi::c_void;
use std::ptr;

use core_foundation::base::{TCFType, ToVoid};
use core_foundation::data::CFData;
use core_foundation::dictionary::CFMutableDictionary;
use core_foundation::error::{CFError, CFErrorRef};
use core_foundation::string::CFString;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject};
use objc2::{msg_send, sel};
use security_framework::access_control::{ProtectionMode, SecAccessControl};
use security_framework::key::{Algorithm, GenerateKeyOptions, KeyType, SecKey, Token};
use security_framework_sys::access_control::{
    kSecAccessControlPrivateKeyUsage, kSecAccessControlUserPresence,
};
use security_framework_sys::item::{
    kSecAttrKeyClass, kSecAttrKeyClassPrivate, kSecAttrKeyType, kSecAttrKeyTypeECSECPrimeRandom,
    kSecAttrTokenID, kSecAttrTokenIDSecureEnclave, kSecUseAuthenticationContext,
};
use security_framework_sys::key::SecKeyCreateWithData;
use zeroize::Zeroizing;

use super::sealed::{KeyGuard, UnlockError, Wrapped};
use crate::error::{CoreError, Result};

// `LAContext` lives here; nothing else in the app links it.
#[link(name = "LocalAuthentication", kind = "framework")]
unsafe extern "C" {}

/// `kSecAttrTokenOID`: the attribute that carries a Secure Enclave key's blob.
const TOKEN_OID: &str = "toid";
/// `LAPolicyDeviceOwnerAuthenticationWithBiometrics`.
const POLICY_BIOMETRICS: isize = 1;
/// Shown in the system prompt after "VibeLens is trying to".
const REASON: &str = "unlock your saved passwords";

const ALGORITHM: Algorithm = Algorithm::ECIESEncryptionCofactorVariableIVX963SHA256AESGCM;

fn la_context() -> Option<Retained<AnyObject>> {
    let class = AnyClass::get(c"LAContext")?;
    // SAFETY: `+[LAContext new]` returns a new object or nil.
    unsafe { msg_send![class, new] }
}

/// Whether this Mac can ask for a fingerprint right now (a sensor, and a finger enrolled).
pub fn biometrics_available() -> bool {
    let Some(context) = la_context() else {
        return false;
    };
    // SAFETY: `-canEvaluatePolicy:error:` takes an `LAPolicy` (NSInteger) and a nullable
    // `NSError **`, and returns BOOL.
    unsafe {
        msg_send![
            &*context,
            canEvaluatePolicy: POLICY_BIOMETRICS,
            error: ptr::null_mut::<*mut AnyObject>(),
        ]
    }
}

/// Touch ID, backed by the Secure Enclave.
#[derive(Debug)]
pub struct SecureEnclave {
    /// Whether using the key needs the user. Only tests turn it off, to run without a finger.
    user_presence: bool,
}

impl Default for SecureEnclave {
    fn default() -> Self {
        Self {
            user_presence: true,
        }
    }
}

fn describe(e: &CFError) -> String {
    format!("{} ({} {})", e.description(), e.domain(), e.code())
}

/// `LAErrorDomain`.
const LA_ERROR_DOMAIN: &str = "com.apple.LocalAuthentication";
/// `NSOSStatusErrorDomain`, where Security.framework reports `OSStatus` codes.
const OSSTATUS_DOMAIN: &str = "NSOSStatusErrorDomain";

fn is_cancel(e: &CFError) -> bool {
    is_cancel_code(&e.domain().to_string(), e.code())
}

/// The codes alone are not enough: -2, -4 and -9 mean other things in other domains.
fn is_cancel_code(domain: &str, code: isize) -> bool {
    match domain {
        // LAErrorUserCancel, LAErrorSystemCancel, LAErrorAppCancel.
        LA_ERROR_DOMAIN => matches!(code, -2 | -4 | -9),
        // errSecUserCanceled.
        OSSTATUS_DOMAIN => code == -128,
        _ => false,
    }
}

/// Turns a stored blob back into the Secure Enclave key, bound to `context` for any prompt.
fn restore(blob: &[u8], context: &AnyObject) -> std::result::Result<SecKey, UnlockError> {
    // Get rule on neither: `CFData::from_buffer` and `CFMutableDictionary::new` are Create
    // calls whose wrappers release them on drop.
    let blob = CFData::from_buffer(blob);
    let mut attributes = CFMutableDictionary::<*const c_void, *const c_void>::new();
    // SAFETY: the statics are Security.framework constants; every value outlives the call
    // below, and the dictionary retains what it is given.
    unsafe {
        attributes.set(
            kSecAttrKeyType.to_void(),
            kSecAttrKeyTypeECSECPrimeRandom.to_void(),
        );
        attributes.set(
            kSecAttrKeyClass.to_void(),
            kSecAttrKeyClassPrivate.to_void(),
        );
        attributes.set(
            kSecAttrTokenID.to_void(),
            kSecAttrTokenIDSecureEnclave.to_void(),
        );
        attributes.set(
            kSecUseAuthenticationContext.to_void(),
            (context as *const AnyObject).cast::<c_void>(),
        );
    }
    let token_oid = CFString::new(TOKEN_OID);
    attributes.set(token_oid.to_void(), blob.to_void());

    let mut error: CFErrorRef = ptr::null_mut();
    // SAFETY: a valid (empty) CFData, a valid dictionary and an out-pointer for the error.
    // The result and the error follow the create rule.
    unsafe {
        let raw = SecKeyCreateWithData(
            CFData::from_buffer(&[]).as_concrete_TypeRef(),
            attributes.as_concrete_TypeRef().cast_const(),
            &mut error,
        );
        if raw.is_null() {
            let why = if error.is_null() {
                "the key could not be restored".to_string()
            } else {
                describe(&CFError::wrap_under_create_rule(error))
            };
            return Err(UnlockError::Failed(why));
        }
        Ok(SecKey::wrap_under_create_rule(raw))
    }
}

/// Whether the key in `wrapped` unwraps the data key without the user: tried with a context
/// that may not show a prompt. A key made with user presence fails here (interaction not
/// allowed); one made without it succeeds, and then the file was not made by this app.
fn usable_without_user(wrapped: &Wrapped) -> std::result::Result<bool, UnlockError> {
    let quiet = la_context()
        .ok_or_else(|| UnlockError::Failed("LocalAuthentication is not available".into()))?;
    // SAFETY: `-setInteractionNotAllowed:` (macOS 10.11+) takes a BOOL and returns nothing.
    unsafe {
        let _: () = msg_send![&*quiet, setInteractionNotAllowed: true];
    }
    let key = restore(&wrapped.guard_key, &quiet)?;
    Ok(key
        .decrypt_data(ALGORITHM, &wrapped.wrapped_key)
        .map(Zeroizing::new)
        .is_ok())
}

impl KeyGuard for SecureEnclave {
    fn wrap_new(&self, data_key: &[u8]) -> Result<Wrapped> {
        let failed = |what: &str, why: String| {
            CoreError::Vault(format!("could not {what} in the Secure Enclave: {why}"))
        };
        let access = SecAccessControl::create_with_protection(
            Some(ProtectionMode::AccessibleWhenUnlockedThisDeviceOnly),
            if self.user_presence {
                kSecAccessControlPrivateKeyUsage | kSecAccessControlUserPresence
            } else {
                kSecAccessControlPrivateKeyUsage
            },
        )
        .map_err(|e| failed("set up a key", e.to_string()))?;
        // No location: the key is not stored in any keychain.
        let mut options = GenerateKeyOptions::default();
        options
            .set_key_type(KeyType::ec_sec_prime_random())
            .set_size_in_bits(256)
            .set_token(Token::SecureEnclave)
            .set_access_control(access);
        let key = SecKey::new(&options).map_err(|e| failed("make a key", describe(&e)))?;

        let attributes = key.attributes();
        let blob = attributes
            .find(CFString::new(TOKEN_OID).to_void())
            // SAFETY: the value of this attribute is a CFData owned by `attributes`.
            .map(|value| unsafe { CFData::wrap_under_get_rule((*value).cast()) }.to_vec())
            .ok_or_else(|| failed("make a key", "the key has no stored form".into()))?;
        let wrapped_key = key
            .public_key()
            .ok_or_else(|| failed("make a key", "the key has no public half".into()))?
            .encrypt_data(ALGORITHM, data_key)
            .map_err(|e| failed("protect the secrets key", describe(&e)))?;
        Ok(Wrapped {
            guard_key: blob,
            wrapped_key,
        })
    }

    fn unwrap(&self, wrapped: &Wrapped) -> std::result::Result<Zeroizing<Vec<u8>>, UnlockError> {
        let context = la_context()
            .ok_or_else(|| UnlockError::Failed("LocalAuthentication is not available".into()))?;
        let reason = CFString::new(REASON);
        // SAFETY: `-setLocalizedReason:` takes an NSString, which CFString is toll-free bridged
        // to, and returns nothing. Guarded because the property is macOS 11+.
        unsafe {
            let responds: bool =
                msg_send![&*context, respondsToSelector: sel!(setLocalizedReason:)];
            if responds {
                let text = reason.as_concrete_TypeRef().cast::<AnyObject>();
                let _: () = msg_send![&*context, setLocalizedReason: text];
            }
        }

        // Refused before any prompt. The expected outcome is that the quiet attempt fails
        // (interaction not allowed) and the real attempt below shows the prompt.
        if self.user_presence && usable_without_user(wrapped)? {
            return Err(UnlockError::Failed(
                "its key does not need Touch ID, so VibeLens did not make it".into(),
            ));
        }
        let key = restore(&wrapped.guard_key, &context)?;

        // This is where the Touch ID prompt appears.
        key.decrypt_data(ALGORITHM, &wrapped.wrapped_key)
            .map(Zeroizing::new)
            .map_err(|e| {
                if is_cancel(&e) {
                    UnlockError::Cancelled
                } else {
                    UnlockError::Failed(describe(&e))
                }
            })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The real Secure Enclave, with a key that does not ask for the user. Skips on a Mac
    /// without one (CI runners are virtual machines).
    #[test]
    fn wraps_and_unwraps_a_key_through_the_secure_enclave() {
        if !biometrics_available() {
            crate::test_services::skip("secure-enclave", "no Touch ID on this machine");
            return;
        }
        let guard = SecureEnclave {
            user_presence: false,
        };
        let data_key = [7u8; 32];
        let wrapped = guard.wrap_new(&data_key).unwrap();
        assert!(!wrapped.guard_key.is_empty());
        assert!(
            !wrapped
                .wrapped_key
                .windows(data_key.len())
                .any(|w| w == data_key)
        );
        let again = guard.unwrap(&wrapped).expect("unwrap");
        assert!(usable_without_user(&wrapped).expect("probe"));
        assert_eq!(again.as_slice(), data_key);

        let other = guard.wrap_new(&data_key).unwrap();
        assert_ne!(other.guard_key, wrapped.guard_key, "a new key every time");
        let mixed = Wrapped {
            guard_key: other.guard_key,
            wrapped_key: wrapped.wrapped_key,
        };
        assert!(matches!(guard.unwrap(&mixed), Err(UnlockError::Failed(_))));
    }

    /// The key the app uses can be made without asking the user anything.
    #[test]
    fn making_the_touch_id_key_does_not_need_the_user() {
        if !biometrics_available() {
            crate::test_services::skip("secure-enclave", "no Touch ID on this machine");
            return;
        }
        let wrapped = SecureEnclave::default().wrap_new(&[1u8; 32]).unwrap();
        assert!(!wrapped.guard_key.is_empty());
        // Neither does the check that it needs the user, which must say that it does.
        assert!(!usable_without_user(&wrapped).expect("probe"));
    }

    /// A file whose key was made without user presence (what another process running as the
    /// user could write) is refused before any prompt.
    #[test]
    fn a_key_that_does_not_need_the_user_is_refused() {
        if !biometrics_available() {
            crate::test_services::skip("secure-enclave", "no Touch ID on this machine");
            return;
        }
        let foreign = SecureEnclave {
            user_presence: false,
        }
        .wrap_new(&[3u8; 32])
        .unwrap();
        match SecureEnclave::default().unwrap(&foreign) {
            Err(UnlockError::Failed(why)) => assert!(why.contains("Touch ID"), "{why}"),
            other => panic!("not refused: {:?}", other.map(|_| ())),
        }
    }

    #[test]
    fn only_local_authentication_codes_count_as_a_cancel() {
        for code in [-2, -4, -9] {
            assert!(is_cancel_code(LA_ERROR_DOMAIN, code));
            assert!(!is_cancel_code(OSSTATUS_DOMAIN, code));
            assert!(!is_cancel_code("com.example.Other", code));
        }
        assert!(is_cancel_code(OSSTATUS_DOMAIN, -128));
        assert!(!is_cancel_code(LA_ERROR_DOMAIN, -128));
        assert!(!is_cancel_code(LA_ERROR_DOMAIN, -1));
    }
}
