//! The OS keychain: the only module that talks to it.
//!
//!   - macOS  : login keychain
//!   - Linux  : Secret Service (GNOME Keyring, KWallet)
//!   - Windows: Credential Manager
//!
//! The store is opened for each operation and closed after it. On Linux it
//! holds a D-Bus connection: one kept for the whole run would not come back
//! after the keyring service restarts, and a failure at startup would last
//! until GitWand restarts. On macOS and Windows opening costs nothing.
//!
//! The default store of `keyring-core` is never set by the app. When a test or
//! the parity probe sets it, it replaces the user's keychain.
//!
//! A secret never appears in an [`Error`] shown with `{}`.

use keyring_core::{CredentialStore, Entry};
use std::sync::Arc;

pub use keyring_core::{Error, Result};

fn open_store() -> Result<Arc<CredentialStore>> {
    if let Some(store) = keyring_core::get_default_store() {
        return Ok(store);
    }
    #[cfg(target_os = "macos")]
    let store = apple_native_keyring_store::keychain::Store::new()?;
    #[cfg(windows)]
    let store = windows_native_keyring_store::Store::new()?;
    #[cfg(all(unix, not(target_os = "macos")))]
    let store = zbus_secret_service_keyring_store::Store::new()?;
    Ok(store)
}

fn entry(service: &str, account: &str) -> Result<Entry> {
    Entry::new_in_store(&open_store()?, service, account)
}

/// The secret of `account`; `Error::NoEntry` when there is none.
pub fn read(service: &str, account: &str) -> Result<String> {
    entry(service, account)?.get_password()
}

/// Store the secret of `account`, over the one it had.
pub fn write(service: &str, account: &str, secret: &str) -> Result<()> {
    entry(service, account)?.set_password(secret)
}

/// Remove the secret of `account`. Having none is not an error; a keychain
/// that cannot be reached is one: the secret may still be there.
pub fn delete(service: &str, account: &str) -> Result<()> {
    match entry(service, account)?.delete_credential() {
        Err(Error::NoEntry) => Ok(()),
        done => done,
    }
}

/// An empty keychain in memory, shared by the tests of this process, instead
/// of the user's.
#[cfg(test)]
pub(crate) fn in_memory_for_tests() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        keyring_core::set_default_store(keyring_core::mock::Store::new().unwrap());
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_secret_is_written_read_replaced_and_deleted() {
        in_memory_for_tests();
        let (service, account) = ("gitwand:test-round-trip", "alice");
        assert!(matches!(read(service, account), Err(Error::NoEntry)));
        write(service, account, "one").unwrap();
        write(service, account, "deux é").unwrap();
        assert_eq!(read(service, account).unwrap(), "deux é");
        delete(service, account).unwrap();
        assert!(matches!(read(service, account), Err(Error::NoEntry)));
        delete(service, account).expect("deleting nothing is not an error");
    }

    #[test]
    fn a_failed_delete_is_reported() {
        in_memory_for_tests();
        let (service, account) = ("gitwand:test-failed-delete", "alice");
        write(service, account, "s3cret").unwrap();
        let held = entry(service, account).unwrap();
        let mock: &keyring_core::mock::Cred = held.as_any().downcast_ref().unwrap();
        mock.set_error(Error::NoStorageAccess("locked".into()));
        assert!(matches!(
            delete(service, account),
            Err(Error::NoStorageAccess(_))
        ));
        assert_eq!(read(service, account).unwrap(), "s3cret");
    }

    /// The real keychain of this machine, with an entry of its own that it
    /// removes: `cargo test --lib real_keychain -- --ignored`, on its own.
    #[test]
    #[ignore = "uses the keychain of this machine"]
    fn the_real_keychain_round_trips() {
        assert!(keyring_core::get_default_store().is_none());
        let service = "gitwand:test-real-keychain";
        let account = format!("test-{}", std::process::id());
        write(service, &account, "one").unwrap();
        let first = read(service, &account);
        let replaced = write(service, &account, "deux é");
        let second = read(service, &account);
        delete(service, &account).unwrap();
        assert_eq!(first.unwrap(), "one");
        replaced.unwrap();
        assert_eq!(second.unwrap(), "deux é");
        assert!(matches!(read(service, &account), Err(Error::NoEntry)));
    }
}
