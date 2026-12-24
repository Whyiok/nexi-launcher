//! Native Windows "Open file" dialog (port of ``util.pick_file``).
//!
//! Uses ``comdlg32!GetOpenFileNameW`` directly so no PowerShell process has to
//! be spawned (see the comment in ``nexi/util.py``).

#![allow(non_snake_case)]

#[cfg(windows)]
mod imp {
    use std::ffi::OsString;
    use std::os::windows::ffi::OsStringExt;
    use std::ptr;
    use std::sync::Mutex;

    type HWND = *mut core::ffi::c_void;
    type HINSTANCE = *mut core::ffi::c_void;

    #[repr(C)]
    struct OpenFileNameW {
        lStructSize: u32,
        hwndOwner: HWND,
        hInstance: HINSTANCE,
        lpstrFilter: *const u16,
        lpstrCustomFilter: *mut u16,
        nMaxCustFilter: u32,
        nFilterIndex: u32,
        lpstrFile: *mut u16,
        nMaxFile: u32,
        lpstrFileTitle: *mut u16,
        nMaxFileTitle: u32,
        lpstrInitialDir: *const u16,
        lpstrTitle: *const u16,
        Flags: u32,
        nFileOffset: u16,
        nFileExtension: u16,
        lpstrDefExt: *const u16,
        lCustData: isize,
        lpfnHook: *mut core::ffi::c_void,
        lpTemplateName: *const u16,
        pvReserved: *mut core::ffi::c_void,
        dwReserved: u32,
        FlagsEx: u32,
    }

    #[link(name = "comdlg32")]
    extern "system" {
        fn GetOpenFileNameW(info: *mut OpenFileNameW) -> i32;
        fn CommDlgExtendedError() -> u32;
    }

    #[link(name = "user32")]
    extern "system" {
        fn GetForegroundWindow() -> HWND;
        fn MessageBoxW(
            hwnd: HWND,
            text: *const u16,
            caption: *const u16,
            flags: u32,
        ) -> i32;
    }

    /// Native Yes/No confirmation. Used for plugin permission changes so
    /// page script cannot fake or auto-click the consent prompt.
    pub fn confirm_impl(title: &str, text: &str) -> bool {
        const MB_YESNO: u32 = 0x0000_0004;
        const MB_ICONQUESTION: u32 = 0x0000_0020;
        const MB_SETFOREGROUND: u32 = 0x0001_0000;
        const MB_TOPMOST: u32 = 0x0004_0000;
        const IDYES: i32 = 6;
        let title_w = wide(title);
        let text_w = wide(text);
        unsafe {
            MessageBoxW(
                ptr::null_mut(),
                text_w.as_ptr(),
                title_w.as_ptr(),
                MB_YESNO | MB_ICONQUESTION | MB_SETFOREGROUND | MB_TOPMOST,
            ) == IDYES
        }
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *mut core::ffi::c_void, flags: u32) -> i32;
        fn CoUninitialize();
    }

    const OFN_READONLY: u32 = 0x0000_0001;
    const OFN_OVERWRITEPROMPT: u32 = 0x0000_0002;
    const OFN_HIDEREADONLY: u32 = 0x0000_0004;
    const OFN_NOCHANGEDIR: u32 = 0x0000_0008;
    const OFN_PATHMUSTEXIST: u32 = 0x0000_0800;
    const OFN_FILEMUSTEXIST: u32 = 0x0000_1000;
    const OFN_EXPLORER: u32 = 0x0008_0000;
    const OFN_DONTADDTORECENT: u32 = 0x0200_0000;
    const OFN_NOVERSION: u32 = 0x0000_0100;

    static PICK_LOCK: Mutex<()> = Mutex::new(());

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn dialog_filter(filters: &[(&str, &str)]) -> Vec<u16> {
        let mut out: Vec<u16> = Vec::new();
        for (label, pattern) in filters {
            out.extend(format!("{label} ({pattern})").encode_utf16());
            out.push(0);
            out.extend(pattern.encode_utf16());
            out.push(0);
        }
        out.push(0);
        out
    }

    pub fn pick_file_impl(
        title: &str,
        filters: &[(&str, &str)],
        default_ext: &str,
    ) -> Result<String, String> {
        let _guard = PICK_LOCK.lock().unwrap();
        unsafe {
            // COINIT_APARTMENTTHREADED = 2; the common dialog expects an STA.
            let init = CoInitializeEx(ptr::null_mut(), 2);
            let initialised = init >= 0;
            let result = run_dialog(title, filters, default_ext);
            if initialised {
                CoUninitialize();
            }
            result
        }
    }

    unsafe fn run_dialog(
        title: &str,
        filters: &[(&str, &str)],
        default_ext: &str,
    ) -> Result<String, String> {
        let mut buffer = vec![0u16; 32768];
        let filter_text = dialog_filter(filters);
        let title_w = wide(title);
        let ext_w = if default_ext.is_empty() {
            None
        } else {
            Some(wide(default_ext))
        };
        let mut info: OpenFileNameW = std::mem::zeroed();
        info.lStructSize = std::mem::size_of::<OpenFileNameW>() as u32;
        info.hwndOwner = GetForegroundWindow();
        info.lpstrFilter = filter_text.as_ptr();
        info.nFilterIndex = 1;
        info.lpstrFile = buffer.as_mut_ptr();
        info.nMaxFile = buffer.len() as u32;
        info.lpstrTitle = title_w.as_ptr();
        info.lpstrDefExt = ext_w.as_ref().map(|value| value.as_ptr()).unwrap_or(ptr::null());
        info.Flags = OFN_EXPLORER
            | OFN_FILEMUSTEXIST
            | OFN_PATHMUSTEXIST
            | OFN_NOCHANGEDIR
            | OFN_HIDEREADONLY
            | OFN_DONTADDTORECENT
            | OFN_NOVERSION;
        let _ = OFN_READONLY;
        let _ = OFN_OVERWRITEPROMPT;
        if GetOpenFileNameW(&mut info) != 0 {
            let len = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
            let text = OsString::from_wide(&buffer[..len])
                .to_string_lossy()
                .to_string();
            return Ok(text);
        }
        let error = CommDlgExtendedError();
        if error != 0 {
            return Err(format!("the file dialog failed (code {error})"));
        }
        Ok(String::new())
    }
    #[repr(C)]
    struct BrowseInfoW {
        hwndOwner: HWND,
        pidlRoot: *mut core::ffi::c_void,
        pszDisplayName: *mut u16,
        lpszTitle: *const u16,
        ulFlags: u32,
        lpfn: *mut core::ffi::c_void,
        lParam: isize,
        iImage: i32,
    }

    #[link(name = "shell32")]
    extern "system" {
        fn SHBrowseForFolderW(info: *mut BrowseInfoW) -> *mut core::ffi::c_void;
        fn SHGetPathFromIDListW(pidl: *const core::ffi::c_void, path: *mut u16) -> i32;
    }

    #[link(name = "ole32")]
    extern "system" {
        fn CoTaskMemFree(ptr: *mut core::ffi::c_void);
    }

    const BIF_RETURNONLYFSDIRS: u32 = 0x0000_0001;
    const BIF_NEWDIALOGSTYLE: u32 = 0x0000_0040;

    pub fn pick_folder_impl(title: &str) -> Result<String, String> {
        let _guard = PICK_LOCK.lock().unwrap();
        unsafe {
            let init = CoInitializeEx(ptr::null_mut(), 2);
            let initialised = init >= 0;
            let title_w = wide(title);
            let mut display = vec![0u16; 260];
            let mut info: BrowseInfoW = std::mem::zeroed();
            info.hwndOwner = GetForegroundWindow();
            info.pszDisplayName = display.as_mut_ptr();
            info.lpszTitle = title_w.as_ptr();
            info.ulFlags = BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE;
            let pidl = SHBrowseForFolderW(&mut info);
            let result = if pidl.is_null() {
                Ok(String::new())
            } else {
                let mut path = vec![0u16; 32768];
                let ok = SHGetPathFromIDListW(pidl, path.as_mut_ptr());
                CoTaskMemFree(pidl);
                if ok != 0 {
                    let len = path.iter().position(|&c| c == 0).unwrap_or(path.len());
                    Ok(OsString::from_wide(&path[..len])
                        .to_string_lossy()
                        .to_string())
                } else {
                    Err("Could not read the selected folder.".to_string())
                }
            };
            if initialised {
                CoUninitialize();
            }
            result
        }
    }
}

pub fn pick_file(
    title: &str,
    filters: &[(&str, &str)],
    default_ext: &str,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        imp::pick_file_impl(title, filters, default_ext)
    }
    #[cfg(not(windows))]
    {
        let _ = (title, filters, default_ext);
        Ok(String::new())
    }
}

pub fn pick_folder(title: &str) -> Result<String, String> {
    #[cfg(windows)]
    {
        imp::pick_folder_impl(title)
    }
    #[cfg(not(windows))]
    {
        let _ = title;
        Ok(String::new())
    }
}

/// Ask the user to confirm an action in a native dialog. Returns True when
/// native dialogs are unavailable (non-Windows), where the page-level
/// confirmation remains the only prompt.
pub fn confirm(title: &str, text: &str) -> bool {
    #[cfg(windows)]
    {
        imp::confirm_impl(title, text)
    }
    #[cfg(not(windows))]
    {
        let _ = (title, text);
        true
    }
}
