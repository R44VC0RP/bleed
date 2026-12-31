#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shobjidl.h>
#include <shellapi.h>
#include <aclapi.h>
#ifndef PSAPI_VERSION
#define PSAPI_VERSION 2
#endif
#include <psapi.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include "os_abi.h"

static wchar_t *wide(const uint8_t *s, size_t n) {
    if (!n || n > INT_MAX || memchr(s, 0, n)) return NULL;
    int len = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)s, (int)n, NULL, 0);
    if (!len) return NULL;
    wchar_t *r = calloc((size_t)len + 1, sizeof(wchar_t));
    if (r) MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)s, (int)n, r, len);
    return r;
}

uint32_t bd_os_open_url(const uint8_t *s, size_t n) {
    wchar_t *url = wide(s, n);
    if (!url) return 0;
    bool ok = (INT_PTR)ShellExecuteW(NULL, L"open", url, NULL, NULL, SW_SHOWNORMAL) > 32;
    free(url);
    return ok;
}

// The dialog's COM apartment owns all shell objects. Publish only the
// selected file system paths to the window thread, after the thread exits.
static struct {
    HANDLE thread;
    HWND owner;
    uint32_t kind, multiple;
    wchar_t *name, *patterns;
    PWSTR *paths;
    DWORD count, index;
} panel;

static void add_path(IShellItem *item) {
    PWSTR path = NULL;
    if (SUCCEEDED(IShellItem_GetDisplayName(item, SIGDN_FILESYSPATH, &path))) panel.paths[panel.count++] = path;
}

static DWORD WINAPI choose(void *unused) {
    (void)unused;
    if (FAILED(CoInitializeEx(NULL, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE))) return 0;
    IFileDialog *dlg = NULL;
    if (SUCCEEDED(CoCreateInstance(panel.kind == 2 ? &CLSID_FileSaveDialog : &CLSID_FileOpenDialog,
            NULL, CLSCTX_INPROC_SERVER, &IID_IFileDialog, (void **)&dlg))) {
        FILEOPENDIALOGOPTIONS flags = FOS_FORCEFILESYSTEM | FOS_NOCHANGEDIR | FOS_PATHMUSTEXIST | FOS_NODEREFERENCELINKS;
        if (panel.kind == 2) {
            flags |= FOS_OVERWRITEPROMPT;
            if (panel.name) IFileDialog_SetFileName(dlg, panel.name);
        } else if (panel.kind == 1) flags |= FOS_PICKFOLDERS;
        else {
            flags |= FOS_FILEMUSTEXIST | (panel.multiple ? FOS_ALLOWMULTISELECT : 0);
            if (panel.patterns) {
                COMDLG_FILTERSPEC spec = {L"Supported files", panel.patterns};
                IFileDialog_SetFileTypes(dlg, 1, &spec);
            }
        }
        if (SUCCEEDED(IFileDialog_SetOptions(dlg, flags)) && SUCCEEDED(IFileDialog_Show(dlg, panel.owner))) {
            if (panel.multiple && panel.kind == 0) {
                IFileOpenDialog *open = NULL;
                IShellItemArray *items = NULL;
                if (SUCCEEDED(IFileDialog_QueryInterface(dlg, &IID_IFileOpenDialog, (void **)&open))) {
                    if (SUCCEEDED(IFileOpenDialog_GetResults(open, &items))) {
                        DWORD count = 0;
                        IShellItemArray_GetCount(items, &count);
                        if (count <= 4096 && (panel.paths = calloc(count, sizeof(PWSTR)))) {
                            for (DWORD i = 0; i < count; ++i) {
                                IShellItem *item = NULL;
                                if (SUCCEEDED(IShellItemArray_GetItemAt(items, i, &item))) {
                                    add_path(item);
                                    IShellItem_Release(item);
                                }
                            }
                        }
                        IShellItemArray_Release(items);
                    }
                    IFileOpenDialog_Release(open);
                }
            } else {
                IShellItem *item = NULL;
                panel.paths = calloc(1, sizeof(PWSTR));
                if (panel.paths && SUCCEEDED(IFileDialog_GetResult(dlg, &item))) {
                    add_path(item);
                    IShellItem_Release(item);
                }
            }
        }
        IFileDialog_Release(dlg);
    }
    CoUninitialize();
    return 0;
}

uint32_t bd_os_dialog(uint32_t kind, uint32_t multiple, const uint8_t *name, size_t n, const uint8_t *accept, size_t a) {
    if (panel.thread || panel.paths) return 0;
    panel.kind = kind;
    panel.multiple = multiple;
    panel.owner = GetActiveWindow();
    panel.name = wide(name, n);
    panel.patterns = wide(accept, a);
    panel.thread = CreateThread(NULL, 0, choose, NULL, 0, NULL);
    if (!panel.thread) { free(panel.name); free(panel.patterns); panel.name = panel.patterns = NULL; }
    return panel.thread != NULL;
}

int32_t bd_os_next_path(uint8_t *out, size_t cap) {
    if (panel.thread) {
        if (WaitForSingleObject(panel.thread, 0) != WAIT_OBJECT_0) return -1;
        CloseHandle(panel.thread);
        panel.thread = NULL;
        free(panel.name); free(panel.patterns);
        panel.name = panel.patterns = NULL;
    }
    while (panel.index < panel.count) {
        PWSTR path = panel.paths[panel.index++];
        int n = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, path, (int)wcslen(path), (char *)out, (int)cap, NULL, NULL);
        CoTaskMemFree(path);
        if (n > 0) return n;
    }
    free(panel.paths);
    panel.paths = NULL;
    panel.index = panel.count = 0;
    return 0;
}

static UINT format(uint32_t kind) {
    if (!kind) return CF_UNICODETEXT;
    return RegisterClipboardFormatW(kind == 1 ? L"HTML Format" : kind == 2 ? L"image/svg+xml" : L"PNG");
}
static int put(UINT fmt, const void *data, size_t n, size_t pad) {
    if (!fmt || !n || n > INT_MAX || !data) return 0;
    HGLOBAL handle = GlobalAlloc(GMEM_MOVEABLE | GMEM_ZEROINIT, n + pad);
    void *p = handle ? GlobalLock(handle) : NULL;
    if (p) {
        memcpy(p, data, n);
        GlobalUnlock(handle);
        if (SetClipboardData(fmt, handle)) return 1;
    }
    if (handle) GlobalFree(handle);
    return 0;
}

static int put_html(const uint8_t *html, size_t n) {
    const char *fmt = "Version:1.0\r\nStartHTML:%010u\r\nEndHTML:%010u\r\nStartFragment:%010u\r\nEndFragment:%010u\r\n";
    const char *pre = "<html><body><!--StartFragment-->", *post = "<!--EndFragment--></body></html>";
    if (n > 67108864) return 0;
    char header[160];
    unsigned start = (unsigned)snprintf(header, sizeof header, fmt, 0u, 0u, 0u, 0u);
    unsigned frag = start + (unsigned)strlen(pre), end = frag + (unsigned)n, total = end + (unsigned)strlen(post);
    char *buf = malloc(total);
    if (!buf) return 0;
    snprintf(buf, start + 1, fmt, start, total, frag, end);
    memcpy(buf + start, pre, strlen(pre));
    memcpy(buf + frag, html, n);
    memcpy(buf + end, post, strlen(post));
    int ok = put(format(1), buf, total, 1);
    free(buf);
    return ok;
}

// Retry briefly when another process (such as a clipboard manager) holds the lock.
static int open_clipboard(HWND hwnd) {
    static const DWORD delays_ms[] = { 1u, 2u, 4u, 8u, 16u };
    const size_t retries = sizeof(delays_ms) / sizeof(delays_ms[0]);
    for (size_t attempt = 0u; ; attempt++) {
        if (OpenClipboard(hwnd)) return 1;
        if (attempt >= retries || GetLastError() != ERROR_ACCESS_DENIED) return 0;
        Sleep(delays_ms[attempt]);
    }
}

void bd_os_set_ui_host(uint64_t ui_host) { (void)ui_host; }

uint32_t bd_os_clip_write(const uint8_t *text, size_t t, const uint8_t *html, size_t h,
                          const uint8_t *svg, size_t s, const uint8_t *png, size_t p) {
    if (!t && !h && !s && !p) return 0;
    if (!open_clipboard(GetActiveWindow())) return 0;
    EmptyClipboard();
    int ok = 0;
    wchar_t *plain = wide(text, t);
    if (plain) { ok |= put(CF_UNICODETEXT, plain, wcslen(plain) * 2, 2); free(plain); }
    if (h) ok |= put_html(html, h);
    if (s) ok |= put(format(2), svg, s, 1);
    if (p) ok |= put(format(3), png, p, 0);
    CloseClipboard();
    return ok;
}

uint32_t bd_os_clip_read(uint32_t k, uint8_t *out, size_t cap) {
    if (!open_clipboard(NULL)) return 0;
    HANDLE data = GetClipboardData(format(k));
    const void *p = data ? GlobalLock(data) : NULL;
    size_t size = data ? GlobalSize(data) : 0;
    uint32_t n = 0;
    if (p && size && size <= 67108864) {
        if (!k) {
            int chars = (int)wcsnlen((const wchar_t *)p, size / 2);
            n = WideCharToMultiByte(CP_UTF8, 0, p, chars, NULL, 0, NULL, NULL);
            if (n && n <= cap) WideCharToMultiByte(CP_UTF8, 0, p, chars, (char *)out, (int)cap, NULL, NULL);
        } else {
            n = k == 3 ? (uint32_t)size : (uint32_t)strnlen((const char *)p, size);
            if (n <= cap) memcpy(out, p, n);
        }
    }
    if (p) GlobalUnlock(data);
    CloseClipboard();
    return n;
}

// Replace inherited ACLs on a freshly created file handle with a single
// protected ACE for the current process user before writing private data.
// Refuses existing readers via FILE_SHARE_WRITE (mirrors apps/server/windows.blood).
uint32_t bd_os_make_private(uint64_t source) {
    HANDLE h = ReOpenFile((HANDLE)(uintptr_t)source,
        READ_CONTROL | WRITE_DAC | FILE_APPEND_DATA,
        FILE_SHARE_WRITE,
        FILE_FLAG_OPEN_REPARSE_POINT);
    if (h == INVALID_HANDLE_VALUE) return 0;
    uint64_t user_buf[32] = {0};
    DWORD used = 0;
    HANDLE tok = (HANDLE)(intptr_t)-4; /* GetCurrentProcessToken() */
    uint32_t ok = 0;
    if (GetTokenInformation(tok, TokenUser, user_buf, (DWORD)sizeof(user_buf), &used) && used >= sizeof(TOKEN_USER)) {
        TOKEN_USER *tu = (TOKEN_USER *)user_buf;
        uint64_t acl_buf[32] = {0};
        PACL acl = (PACL)acl_buf;
        if (tu->User.Sid &&
            InitializeAcl(acl, (DWORD)sizeof(acl_buf), ACL_REVISION) &&
            AddAccessAllowedAce(acl, ACL_REVISION, FILE_ALL_ACCESS, tu->User.Sid) &&
            SetSecurityInfo(h, SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                NULL, NULL, acl, NULL) == ERROR_SUCCESS) {
            ok = 1;
        }
    }
    CloseHandle(h);
    return ok;
}

// Publish a sibling relative to the pinned directory, without re-resolving
// the parent by name. SetFileInformationByHandle disallows relative roots.
uint32_t bd_os_replace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n) {
    wchar_t *w = wide(leaf, n);
    if (!w) return 0;
    size_t len = wcslen(w);
    if (len > 255 || wcspbrk(w, L"\\/:")) { free(w); return 0; }
    HANDLE file = ReOpenFile((HANDLE)(uintptr_t)source, DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_FLAG_OPEN_REPARSE_POINT);
    if (file == INVALID_HANDLE_VALUE) { free(w); return 0; }
    typedef LONG (NTAPI *SetInfo)(HANDLE, void *, void *, ULONG, int);
    SetInfo set = (SetInfo)(void *)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile");
    ULONG_PTR status[2] = {0, 0};
    size_t size = sizeof(FILE_RENAME_INFO) + len * sizeof(wchar_t);
    FILE_RENAME_INFO *info = calloc(1, size);
    int ok = 0;
    if (info && set) {
        info->ReplaceIfExists = TRUE;
        info->RootDirectory = (HANDLE)(uintptr_t)root;
        info->FileNameLength = (DWORD)len * 2;
        memcpy(info->FileName, w, len * 2);
        ok = set(file, status, info, (ULONG)size, 10) == 0;
    }
    free(info);
    free(w);
    CloseHandle(file);
    return ok;
}

void bd_os_pump(void) {}

uint32_t bd_os_titlebar_poll(uint64_t ui_host, float *out, size_t cap) {
    (void)ui_host; (void)out; (void)cap;
    return 0;
}

void bd_os_titlebar_action(uint64_t ui_host) { (void)ui_host; }

int32_t bd_os_next_open_path(uint8_t *out, size_t cap) { (void)out; (void)cap; return 0; }

uint32_t bd_os_menu_set(const uint8_t *json, size_t n) { (void)json; (void)n; return 0u; }

uint32_t bd_os_menu_next(void) { return 0u; }

int32_t bd_os_confirm_handoff(const uint8_t *name, size_t n) { (void)name; (void)n; return -1; }

uint32_t bd_os_mem_info(uint64_t *total_out, uint64_t *avail_out, uint64_t *rss_out) {
    if (total_out) *total_out = 0u;
    if (avail_out) *avail_out = 0u;
    if (rss_out) *rss_out = 0u;

    MEMORYSTATUSEX ms;
    memset(&ms, 0, sizeof(ms));
    ms.dwLength = (DWORD)sizeof(ms);
    if (!GlobalMemoryStatusEx(&ms) || ms.ullTotalPhys == 0u) return 0u;

    uint64_t total = (uint64_t)ms.ullTotalPhys;
    uint64_t avail = (uint64_t)ms.ullAvailPhys;
    if (avail > total) avail = total;

    uint64_t rss = 0u;
    // Resolve K32GetProcessMemoryInfo from kernel32.dll so callers do not need psapi.lib.
    typedef BOOL (WINAPI *GetProcMemFn)(HANDLE, PPROCESS_MEMORY_COUNTERS, DWORD);
    HMODULE k32 = GetModuleHandleW(L"kernel32.dll");
    GetProcMemFn get_mem = k32 ? (GetProcMemFn)(void *)GetProcAddress(k32, "K32GetProcessMemoryInfo") : NULL;
    if (get_mem) {
        PROCESS_MEMORY_COUNTERS pmc;
        memset(&pmc, 0, sizeof(pmc));
        pmc.cb = (DWORD)sizeof(pmc);
        if (get_mem(GetCurrentProcess(), &pmc, (DWORD)sizeof(pmc))) {
            rss = (uint64_t)pmc.WorkingSetSize;
        }
    }

    if (total_out) *total_out = total;
    if (avail_out) *avail_out = avail;
    if (rss_out) *rss_out = rss;
    return 1u;
}

uint32_t bd_os_disk_free(const uint8_t *path, size_t n, uint64_t *free_out, uint64_t *total_out) {
    if (free_out) *free_out = 0u;
    if (total_out) *total_out = 0u;
    if (!path || n == 0u || n > 32768u || memchr(path, 0, n) != NULL) return 0u;

    wchar_t *wpath = wide(path, n);
    if (!wpath) return 0u;

    ULARGE_INTEGER avail, total, total_free;
    avail.QuadPart = 0u;
    total.QuadPart = 0u;
    total_free.QuadPart = 0u;
    BOOL ok = GetDiskFreeSpaceExW(wpath, &avail, &total, &total_free);
    if (!ok && GetLastError() == ERROR_DIRECTORY) {
        // Match POSIX statvfs when given an existing file path by querying its parent directory.
        DWORD attrs = GetFileAttributesW(wpath);
        if (attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0u) {
            size_t len = wcslen(wpath);
            while (len > 0u && wpath[len - 1u] != L'\\' && wpath[len - 1u] != L'/') len--;
            if (len > 0u) {
                // Retain the trailing separator (required by GetDiskFreeSpaceExW for drive roots and UNC shares).
                wpath[len] = L'\0';
                ok = GetDiskFreeSpaceExW(wpath, &avail, &total, &total_free);
            }
        }
    }
    free(wpath);
    if (!ok) return 0u;

    if (free_out) *free_out = (uint64_t)avail.QuadPart;
    if (total_out) *total_out = (uint64_t)total.QuadPart;
    return 1u;
}
