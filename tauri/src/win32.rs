//! The few Win32 calls the Tauri shell needs and Tauri does not expose:
//! native edge resizing (WM_NCLBUTTONDOWN), waiting for a process to exit
//! (used by the `--nexi-restart` helper) and a message box for startup errors.

#![allow(dead_code)]

#[cfg(windows)]
mod imp {
    use core::ffi::c_void;
    use std::time::Duration;

    const WM_NCLBUTTONDOWN: u32 = 0x00A1;
    const SYNCHRONIZE: u32 = 0x0010_0000;
    const INFINITE: u32 = 0xFFFF_FFFF;
    const MB_ICONERROR: u32 = 0x0000_0010;

    #[link(name = "user32")]
    extern "system" {
        fn ReleaseCapture() -> i32;
        fn SendMessageW(hwnd: *mut c_void, msg: u32, wparam: usize, lparam: isize)
            -> isize;
        fn MessageBoxW(hwnd: *mut c_void, text: *const u16, caption: *const u16,
                       kind: u32) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn WaitForSingleObject(handle: *mut c_void, ms: u32) -> u32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }

    pub fn edge_code(edge: &str) -> Option<usize> {
        Some(match edge {
            "left" => 10,
            "right" => 11,
            "top" => 12,
            "topleft" => 13,
            "topright" => 14,
            "bottom" => 15,
            "bottomleft" => 16,
            "bottomright" => 17,
            _ => return None,
        })
    }

    /// Let Windows run its own resize loop from *hwnd*'s edge. Blocks until
    /// the mouse button is released, so call it on the main thread.
    pub unsafe fn start_resize(hwnd: usize, edge_code: usize) -> bool {
        ReleaseCapture();
        SendMessageW(hwnd as *mut c_void, WM_NCLBUTTONDOWN, edge_code, 0);
        true
    }

    /// Block until *pid* exits (or *timeout* passes). Returns true on exit.
    pub fn wait_for_pid(pid: u32, timeout: Option<Duration>) -> bool {
        unsafe {
            let handle = OpenProcess(SYNCHRONIZE, 0, pid);
            if handle.is_null() {
                return true; // already gone
            }
            let wait = timeout
                .map(|value| value.as_millis().min(INFINITE as u128) as u32)
                .unwrap_or(INFINITE);
            let result = WaitForSingleObject(handle, wait);
            CloseHandle(handle);
            result == 0 // WAIT_OBJECT_0
        }
    }

    pub fn message_box(title: &str, text: &str) {
        let title: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
        let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
        unsafe {
            MessageBoxW(core::ptr::null_mut(), text.as_ptr(), title.as_ptr(),
                        MB_ICONERROR);
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use std::time::Duration;

    pub fn edge_code(_edge: &str) -> Option<usize> {
        None
    }

    pub unsafe fn start_resize(_hwnd: usize, _edge_code: usize) -> bool {
        false
    }

    pub fn wait_for_pid(_pid: u32, _timeout: Option<Duration>) -> bool {
        true
    }

    pub fn message_box(_title: &str, _text: &str) {}
}

pub use imp::{edge_code, message_box, start_resize, wait_for_pid};
