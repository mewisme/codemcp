//! Who may open the engine's named pipes (Windows).
//!
//! A named pipe is found by its name, which any account of the machine can
//! list, and the security a pipe gets by default lets everyone read it. The
//! pipes here carry a script's data between its own processes, so only the
//! user the engine runs as (and the system) gets access; in an `AppContainer`
//! also the container, whose processes an access check asks for on top of
//! their user.

use std::{io, mem, ptr, sync::LazyLock};

use windows_sys::Win32::{
	Foundation::{CloseHandle, HANDLE, LocalFree},
	Security::{
		Authorization::{
			ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
			SDDL_REVISION_1,
		},
		GetTokenInformation, PSID, SECURITY_ATTRIBUTES, TOKEN_APPCONTAINER_INFORMATION,
		TOKEN_INFORMATION_CLASS, TOKEN_QUERY, TOKEN_USER, TokenAppContainerSid, TokenUser,
	},
	System::Threading::{GetCurrentProcess, OpenProcessToken},
};

/// The security attributes of a pipe only this user and the system may open;
/// its handle is not inherited.
///
/// # Errors
///
/// The Win32 error that kept the access list from being built.
pub fn owner_only() -> io::Result<SECURITY_ATTRIBUTES> {
	/// The security descriptor's address (kept for the life of the process),
	/// or the error code.
	static DESCRIPTOR: LazyLock<Result<usize, i32>> =
		LazyLock::new(|| descriptor().map_err(|e| e.raw_os_error().unwrap_or_default()));
	let descriptor = (*DESCRIPTOR).map_err(io::Error::from_raw_os_error)?;
	Ok(SECURITY_ATTRIBUTES {
		nLength:              mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
		lpSecurityDescriptor: ptr::with_exposed_provenance_mut(descriptor),
		bInheritHandle:       0,
	})
}

fn check(ok: i32) -> io::Result<()> {
	if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

/// Builds the descriptor: a protected access list with full access for this
/// process's user, its `AppContainer` if it runs in one, and the system.
fn descriptor() -> io::Result<usize> {
	let mut token: HANDLE = ptr::null_mut();
	// SAFETY: the pseudo handle needs no closing; `token` is written on success.
	check(unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut token) })?;
	let sids = token_sids(token);
	// SAFETY: `token` is ours and still open.
	unsafe { CloseHandle(token) };
	let mut list = String::from("D:P(A;;GA;;;SY)");
	for sid in sids? {
		list.push_str(&format!("(A;;GA;;;{sid})"));
	}
	let list: Vec<u16> = list.encode_utf16().chain([0]).collect();
	let mut descriptor = ptr::null_mut();
	// SAFETY: `list` is NUL-terminated; `descriptor` is written on success and
	// deliberately never freed.
	check(unsafe {
		ConvertStringSecurityDescriptorToSecurityDescriptorW(
			list.as_ptr(),
			SDDL_REVISION_1,
			&raw mut descriptor,
			ptr::null_mut(),
		)
	})?;
	Ok(descriptor.expose_provenance())
}

/// The user of `token` and, if it has one, its `AppContainer`.
fn token_sids(token: HANDLE) -> io::Result<Vec<String>> {
	let user = token_information(token, TokenUser)?;
	// SAFETY: the call filled the buffer, aligned for it, with a `TOKEN_USER`
	// whose SID lies in the same buffer.
	let mut sids = vec![sid_string(unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid })?];
	let container = token_information(token, TokenAppContainerSid)?;
	// SAFETY: as above.
	let container =
		unsafe { (*container.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>()).TokenAppContainer };
	if !container.is_null() {
		sids.push(sid_string(container)?);
	}
	Ok(sids)
}

/// The information `class` of `token`, in a buffer aligned for its struct.
fn token_information(token: HANDLE, class: TOKEN_INFORMATION_CLASS) -> io::Result<Vec<usize>> {
	// Room for the struct and the longest SID (68 bytes).
	let mut buf = vec![0usize; 32];
	let mut len = 0u32;
	// SAFETY: `buf` is writable for the length given.
	check(unsafe {
		GetTokenInformation(
			token,
			class,
			buf.as_mut_ptr().cast(),
			mem::size_of_val(buf.as_slice()) as u32,
			&raw mut len,
		)
	})?;
	Ok(buf)
}

/// `S-1-…` for `sid`.
fn sid_string(sid: PSID) -> io::Result<String> {
	let mut text = ptr::null_mut();
	// SAFETY: `sid` is a valid SID; `text` is written on success.
	check(unsafe { ConvertSidToStringSidW(sid, &raw mut text) })?;
	// SAFETY: the call returned a NUL-terminated string, freed once here.
	unsafe {
		let len = (0..).take_while(|&i| *text.add(i) != 0).count();
		let owned = String::from_utf16_lossy(std::slice::from_raw_parts(text, len));
		LocalFree(text.cast());
		Ok(owned)
	}
}

#[cfg(test)]
mod tests {
	use std::{fs, os::windows::io::AsRawHandle as _};

	use windows_sys::Win32::Security::{
		Authorization::{
			ConvertSecurityDescriptorToStringSecurityDescriptorW, GetSecurityInfo, SE_KERNEL_OBJECT,
		},
		DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
	};

	use super::*;
	use crate::{
		bash::{
			Fs as _, FsPoll,
			fs::{TempNode, TempPurpose},
		},
		sys::{StdFs, pump::os},
	};

	/// The access list of the pipe `file` is an end of, as text.
	fn access_list(file: &fs::File) -> String {
		let mut descriptor = ptr::null_mut();
		// SAFETY: an open handle with READ_CONTROL; the outputs not asked for
		// are null.
		let code = unsafe {
			GetSecurityInfo(
				file.as_raw_handle().cast(),
				SE_KERNEL_OBJECT,
				DACL_SECURITY_INFORMATION,
				ptr::null_mut(),
				ptr::null_mut(),
				ptr::null_mut(),
				ptr::null_mut(),
				&raw mut descriptor,
			)
		};
		assert_eq!(code, 0, "the access list can be read");
		text_of(descriptor)
	}

	fn text_of(descriptor: PSECURITY_DESCRIPTOR) -> String {
		let mut text = ptr::null_mut();
		// SAFETY: the descriptor just read; `text` is written on success.
		check(unsafe {
			ConvertSecurityDescriptorToStringSecurityDescriptorW(
				descriptor,
				SDDL_REVISION_1,
				DACL_SECURITY_INFORMATION,
				&raw mut text,
				ptr::null_mut(),
			)
		})
		.unwrap();
		// SAFETY: a NUL-terminated string.
		unsafe {
			let len = (0..).take_while(|&i| *text.add(i) != 0).count();
			String::from_utf16_lossy(std::slice::from_raw_parts(text, len))
		}
	}

	/// Exactly the system and this user are listed, each allowed (`FA` is
	/// what `GA` means for a pipe).
	fn assert_owner_only(file: &fs::File) {
		let list = access_list(file);
		let asked = text_of(owner_only().unwrap().lpSecurityDescriptor);
		assert_eq!(list, asked.replace(";GA;", ";FA;"));
		assert_eq!(list.matches("(A;").count(), 2, "{list}");
		assert_eq!(list.matches('(').count(), 2, "{list}");
	}

	/// Failure mode: pipes created with the default access list, which lets
	/// every account of the machine read them.
	#[test]
	fn only_this_user_and_the_system_may_open_a_pipe() {
		let (_ours, child) = os::pipe(false).unwrap();
		assert_owner_only(&child);
		let (_ours, name) = os::named_pipe(true).unwrap();
		assert_owner_only(&fs::File::open(name).unwrap());
		let made = StdFs::default().mkfifo_or_temp(TempPurpose::ProcSub { output: false });
		let FsPoll::Ready(Ok(TempNode { path, .. })) = made else {
			panic!("the pipe is made at once");
		};
		assert_owner_only(&fs::File::open(path.to_string()).unwrap());
	}
}
