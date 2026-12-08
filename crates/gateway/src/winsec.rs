//! Windows: build a protected DACL that grants the pipe to the current user only.
// FFI against the Win32 security APIs; every call site is documented below.
#![allow(unsafe_code)]

use interprocess::os::windows::security_descriptor::SecurityDescriptor;
use windows_sys::Win32::Foundation::{CloseHandle, LocalFree};
use windows_sys::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows_sys::Win32::Security::{GetTokenInformation, TOKEN_QUERY, TOKEN_USER, TokenUser};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

/// SID of the current process owner, as a string like `S-1-5-21-...`.
pub fn current_user_sid() -> std::io::Result<String> {
    // SAFETY: all pointers passed are valid for the duration of each call; the token handle is closed and the
    // string allocated by ConvertSidToStringSidW is released with LocalFree, as documented by Win32.
    unsafe {
        let mut token = std::ptr::null_mut();
        if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) == 0 {
            return Err(std::io::Error::last_os_error());
        }
        let mut len = 0u32;
        GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len);
        let mut buf = vec![0u8; len as usize];
        if GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len) == 0 {
            let e = std::io::Error::last_os_error();
            CloseHandle(token);
            return Err(e);
        }
        let user = &*(buf.as_ptr().cast::<TOKEN_USER>());
        let mut sid_w: *mut u16 = std::ptr::null_mut();
        if ConvertSidToStringSidW(user.User.Sid, &mut sid_w) == 0 {
            let e = std::io::Error::last_os_error();
            CloseHandle(token);
            return Err(e);
        }
        let mut n = 0;
        while *sid_w.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(sid_w, n));
        LocalFree(sid_w.cast());
        CloseHandle(token);
        Ok(s)
    }
}

/// Security descriptor: protected DACL, full access for the current user only (no Everyone, no anonymous).
pub fn user_only_descriptor() -> std::io::Result<SecurityDescriptor> {
    let sddl = format!("D:P(A;;GA;;;{})", current_user_sid()?);
    let wide: Vec<u16> = sddl.encode_utf16().chain(std::iter::once(0)).collect();
    let c = widestring::U16CStr::from_slice_truncate(&wide).map_err(std::io::Error::other)?;
    SecurityDescriptor::deserialize(c)
}

/// Reads back the owner and DACL of a live named pipe as SDDL (diagnostics and tests).
pub fn pipe_sddl(name: &str) -> std::io::Result<String> {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::Security::Authorization::{
        ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1,
        SE_KERNEL_OBJECT,
    };
    use windows_sys::Win32::Security::{DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION};
    use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING, READ_CONTROL};
    let path: Vec<u16> = format!(r"\\.\pipe\{name}")
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    // SAFETY: the path is NUL-terminated; every out-pointer is valid; handle and allocations are released below.
    unsafe {
        let h = CreateFileW(
            path.as_ptr(),
            READ_CONTROL,
            0,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        );
        if h == INVALID_HANDLE_VALUE {
            return Err(std::io::Error::last_os_error());
        }
        let mut sd = std::ptr::null_mut();
        let rc = GetSecurityInfo(
            h,
            SE_KERNEL_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &mut sd,
        );
        if rc != 0 {
            CloseHandle(h);
            return Err(std::io::Error::from_raw_os_error(rc as i32));
        }
        let mut out: *mut u16 = std::ptr::null_mut();
        let ok = ConvertSecurityDescriptorToStringSecurityDescriptorW(
            sd,
            SDDL_REVISION_1,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut out,
            std::ptr::null_mut(),
        );
        if ok == 0 {
            let e = std::io::Error::last_os_error();
            LocalFree(sd.cast());
            CloseHandle(h);
            return Err(e);
        }
        let mut n = 0;
        while *out.add(n) != 0 {
            n += 1;
        }
        let s = String::from_utf16_lossy(std::slice::from_raw_parts(out, n));
        LocalFree(out.cast());
        LocalFree(sd.cast());
        CloseHandle(h);
        Ok(s)
    }
}
