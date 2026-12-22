//! Local-validator stand-in for the Pyth receiver program, for compute measurements only (client/scripts/measure-compute.mjs).
//! Loaded at the real receiver id, so the accounts it writes are owned by that id, as real PriceUpdateV2 accounts are. It has one
//! instruction: write the instruction data at the start of account 0, which must be writable and owned by this program (the
//! runtime refuses the write otherwise). Nothing else is checked. NOT the real program, never deploy it anywhere public.
//!
//! No dependencies: it reads the loader's serialized input itself (aligned layout: account count; per account dup flag, signer,
//! writable, executable, 4 padding bytes, key, owner, lamports, data length, data, 10 KiB realloc room, padding to 8, rent epoch;
//! then the instruction data length and data).
#![no_std]

const NOT_ENOUGH_ACCOUNT_KEYS: u64 = 11 << 32;
const INVALID_ARGUMENT: u64 = 2 << 32;
const ACCOUNT_DATA_TOO_SMALL: u64 = 5 << 32;
const MAX_PERMITTED_DATA_INCREASE: usize = 10 * 1024;

unsafe fn read_u64(p: *const u8) -> u64 {
    u64::from_le_bytes(*(p as *const [u8; 8]))
}

/// # Safety
/// Called by the runtime with its serialized input.
#[no_mangle]
pub unsafe extern "C" fn entrypoint(input: *mut u8) -> u64 {
    let n = read_u64(input) as usize;
    let mut p = input.add(8);
    if n == 0 {
        return NOT_ENOUGH_ACCOUNT_KEYS;
    }
    // Account 0. It cannot be a duplicate of an earlier one, so its flag is 0xff.
    if *p != 0xff || *p.add(2) == 0 {
        return INVALID_ARGUMENT;
    }
    let data_len = read_u64(p.add(8 + 32 + 32 + 8)) as usize;
    let data = p.add(8 + 32 + 32 + 8 + 8);
    // Skip the rest of the accounts to reach the instruction data.
    let mut i = 0;
    while i < n {
        if *p != 0xff {
            p = p.add(8); // a duplicate: its index and 7 padding bytes
        } else {
            let len = read_u64(p.add(8 + 32 + 32 + 8)) as usize;
            let body = 8 + 32 + 32 + 8 + 8 + len + MAX_PERMITTED_DATA_INCREASE;
            p = p.add((body + 7) & !7).add(8); // padded to 8, then the rent epoch
        }
        i += 1;
    }
    let ix_len = read_u64(p) as usize;
    let ix = p.add(8);
    if ix_len > data_len {
        return ACCOUNT_DATA_TOO_SMALL;
    }
    let mut k = 0;
    while k < ix_len {
        core::ptr::write_volatile(data.add(k), *ix.add(k));
        k += 1;
    }
    0
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    loop {}
}
