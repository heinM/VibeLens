//! The macOS [`KeyGuard`]: a Secure Enclave key that needs Touch ID to use.
//!
//! The key never enters the keychain. The Secure Enclave hands out an opaque blob that only
//! this Mac's enclave can turn back into the key (what CryptoKit calls `dataRepresentation`),
//! and that blob is stored next to the wrapped data key. So no keychain entitlement is needed,
//! and the key does not depend on the app's code signature: a new build of the app can use it.
//!
//! Access control is "user presence": Touch ID or Apple Watch, with the login password as the
//! system's own fallback (lid closed, wet finger, too many failed tries).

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

fn is_cancel(e: &CFError) -> bool {
    // LAErrorUserCancel, LAErrorSystemCancel, LAErrorAppCancel, errSecUserCanceled.
    matches!(e.code(), -2 | -4 | -9 | -128)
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

        let blob = CFData::from_buffer(&wrapped.guard_key);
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
                Retained::as_ptr(&context).cast::<c_void>(),
            );
        }
        let token_oid = CFString::new(TOKEN_OID);
        attributes.set(token_oid.to_void(), blob.to_void());

        let mut error: CFErrorRef = ptr::null_mut();
        // SAFETY: a valid (empty) CFData, a valid dictionary and an out-pointer for the error.
        // The result follows the create rule.
        let key = unsafe {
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
            SecKey::wrap_under_create_rule(raw)
        };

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
    }
}
