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
// Returns 1 on success, 2 when !replace and destination exists
// (STATUS_OBJECT_NAME_COLLISION), and 0 on any other error.
static uint32_t bd_os_rename_impl(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n, BOOLEAN replace) {
    wchar_t *w = wide(leaf, n);
    if (!w) return 0;
    size_t len = wcslen(w);
    if (len == 0 || len > 255 || wcspbrk(w, L"\\/:")) { free(w); return 0; }
    HANDLE file = ReOpenFile((HANDLE)(uintptr_t)source, DELETE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_FLAG_OPEN_REPARSE_POINT);
    if (file == INVALID_HANDLE_VALUE) { free(w); return 0; }
    typedef LONG (NTAPI *SetInfo)(HANDLE, void *, void *, ULONG, int);
    SetInfo set = (SetInfo)(void *)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtSetInformationFile");
    ULONG_PTR status[2] = {0, 0};
    size_t size = sizeof(FILE_RENAME_INFO) + len * sizeof(wchar_t);
    FILE_RENAME_INFO *info = calloc(1, size);
    uint32_t rc = 0;
    if (info && set) {
        info->ReplaceIfExists = replace ? TRUE : FALSE;
        info->RootDirectory = (HANDLE)(uintptr_t)root;
        info->FileNameLength = (DWORD)(len * sizeof(wchar_t));
        memcpy(info->FileName, w, len * sizeof(wchar_t));
        LONG nt = set(file, status, info, (ULONG)size, 10);
        if (nt == 0) rc = 1;
        else if (!replace && nt == (LONG)0xC0000035L) rc = 2;
    }
    free(info);
    free(w);
    CloseHandle(file);
    return rc;
}

uint32_t bd_os_replace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n) {
    return bd_os_rename_impl(root, source, leaf, n, TRUE) == 1 ? 1u : 0u;
}

uint32_t bd_os_rename_noreplace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n) {
    return bd_os_rename_impl(root, source, leaf, n, FALSE);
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

// Host-owned native Win32 secure password field.
// Uses an owned borderless WS_POPUP (not WS_CHILD) because pkg/ui's D3D12
// backend presents with DXGI_SWAP_EFFECT_FLIP_DISCARD / DirectComposition,
// which occludes GDI child windows placed directly on the swapchain HWND.
// As an owned popup (never HWND_TOPMOST), it stays above the owner window and
// below other applications when switching focus.
#ifndef EM_SETCUEBANNER
#define EM_SETCUEBANNER 0x1501
#endif

static const wchar_t *const BD_SEC_CLASS = L"BleedSecretPopup";
static bool g_sec_class_reg = false;
static HWND g_sec_owner = NULL;
static HWND g_sec_popup = NULL;
static HWND g_sec_edit = NULL;
static WNDPROC g_sec_orig_edit_proc = NULL;
static HFONT g_sec_font = NULL;
static HBRUSH g_sec_bg_brush = NULL;
static int g_sec_font_px = 0;
static uint32_t g_sec_req = 0u;
static bool g_sec_reveal = false;
static bool g_sec_dark = true;
static bool g_sec_submitted = false;
static bool g_sec_cancelled = false;
static RECT g_sec_last_rc = {0, 0, 0, 0};

static float bd_sec_dpi_scale(HWND hwnd) {
    typedef UINT (WINAPI *GetDpiForWindowFn)(HWND);
    static GetDpiForWindowFn fn = NULL;
    static bool looked_up = false;
    if (!looked_up) {
        looked_up = true;
        HMODULE u32 = GetModuleHandleW(L"user32.dll");
        if (u32) fn = (GetDpiForWindowFn)(void *)GetProcAddress(u32, "GetDpiForWindow");
    }
    if (fn && hwnd) {
        UINT dpi = fn(hwnd);
        if (dpi >= 48u && dpi <= 960u) return (float)dpi / 96.0f;
    }
    HDC dc = GetDC(hwnd);
    if (dc) {
        int dpi = GetDeviceCaps(dc, LOGPIXELSX);
        ReleaseDC(hwnd, dc);
        if (dpi >= 48 && dpi <= 960) return (float)dpi / 96.0f;
    }
    return 1.0f;
}

static void bd_sec_wipe_edit(HWND edit) {
    if (!edit || !IsWindow(edit)) return;
    // Clear undo buffer and overwrite text before setting empty string.
    SendMessageW(edit, EM_EMPTYUNDOBUFFER, 0, 0);
    SetWindowTextW(edit, L"");
    SendMessageW(edit, EM_EMPTYUNDOBUFFER, 0, 0);
}

static void bd_sec_destroy(void) {
    if (g_sec_edit && IsWindow(g_sec_edit)) {
        bd_sec_wipe_edit(g_sec_edit);
        if (g_sec_orig_edit_proc) {
            SetWindowLongPtrW(g_sec_edit, GWLP_WNDPROC, (LONG_PTR)g_sec_orig_edit_proc);
        }
    }
    g_sec_orig_edit_proc = NULL;
    g_sec_edit = NULL;
    if (g_sec_popup && IsWindow(g_sec_popup)) {
        DestroyWindow(g_sec_popup);
    }
    g_sec_popup = NULL;
    if (g_sec_font) { DeleteObject(g_sec_font); g_sec_font = NULL; }
    if (g_sec_bg_brush) { DeleteObject(g_sec_bg_brush); g_sec_bg_brush = NULL; }
    g_sec_font_px = 0;
    g_sec_owner = NULL;
    g_sec_req = 0u;
    g_sec_reveal = false;
    g_sec_submitted = false;
    g_sec_cancelled = false;
    g_sec_last_rc.left = g_sec_last_rc.top = g_sec_last_rc.right = g_sec_last_rc.bottom = 0;
}

static LRESULT CALLBACK bd_sec_edit_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_KEYDOWN) {
        if (wp == VK_RETURN) { g_sec_submitted = true; return 0; }
        if (wp == VK_ESCAPE) { g_sec_cancelled = true; return 0; }
        if (wp == 'A' && (GetKeyState(VK_CONTROL) & 0x8000) != 0) {
            SendMessageW(hwnd, EM_SETSEL, 0, -1);
            return 0;
        }
    } else if (msg == WM_CHAR && (wp == VK_RETURN || wp == VK_ESCAPE || wp == 1)) {
        return 0; // Suppress default system beep for Enter/Escape/Ctrl+A.
    } else if (msg == WM_COPY || msg == WM_CUT) {
        if (!g_sec_reveal) return 0;
    } else if (msg == WM_NCDESTROY) {
        WNDPROC orig = g_sec_orig_edit_proc;
        g_sec_orig_edit_proc = NULL;
        if (orig) return CallWindowProcW(orig, hwnd, msg, wp, lp);
    }
    return g_sec_orig_edit_proc ? CallWindowProcW(g_sec_orig_edit_proc, hwnd, msg, wp, lp)
                                : DefWindowProcW(hwnd, msg, wp, lp);
}

static LRESULT CALLBACK bd_sec_popup_proc(HWND hwnd, UINT msg, WPARAM wp, LPARAM lp) {
    if (msg == WM_CTLCOLOREDIT || msg == WM_CTLCOLORSTATIC) {
        HDC dc = (HDC)wp;
        COLORREF bg = g_sec_dark ? RGB(36, 36, 41) : RGB(255, 255, 255);
        COLORREF fg = g_sec_dark ? RGB(242, 242, 245) : RGB(26, 26, 31);
        SetBkColor(dc, bg);
        SetTextColor(dc, fg);
        if (!g_sec_bg_brush) g_sec_bg_brush = CreateSolidBrush(bg);
        return (LRESULT)g_sec_bg_brush;
    }
    if (msg == WM_ERASEBKGND) {
        HDC dc = (HDC)wp;
        RECT rc;
        GetClientRect(hwnd, &rc);
        COLORREF bg = g_sec_dark ? RGB(36, 36, 41) : RGB(255, 255, 255);
        if (!g_sec_bg_brush) g_sec_bg_brush = CreateSolidBrush(bg);
        FillRect(dc, &rc, g_sec_bg_brush);
        return 1;
    }
    if (msg == WM_SETFOCUS && g_sec_edit && IsWindow(g_sec_edit)) {
        SetFocus(g_sec_edit);
        return 0;
    }
    return DefWindowProcW(hwnd, msg, wp, lp);
}

static void bd_sec_ensure_font(int px) {
    if (px < 10) px = 10;
    if (px > 64) px = 64;
    if (g_sec_font && g_sec_font_px == px) return;
    HFONT nf = CreateFontW(-px, 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE,
                           DEFAULT_CHARSET, OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS,
                           CLEARTYPE_QUALITY, DEFAULT_PITCH | FF_DONTCARE, L"Segoe UI");
    if (!nf) return;
    if (g_sec_edit && IsWindow(g_sec_edit)) SendMessageW(g_sec_edit, WM_SETFONT, (WPARAM)nf, TRUE);
    if (g_sec_font) DeleteObject(g_sec_font);
    g_sec_font = nf;
    g_sec_font_px = px;
}

static HWND bd_sec_find_owner(void) {
    if (g_sec_owner && IsWindow(g_sec_owner)) return g_sec_owner;
    HWND act = GetActiveWindow();
    if (act && act != g_sec_popup) return GetAncestor(act, GA_ROOT);
    HWND foc = GetFocus();
    if (foc && foc != g_sec_popup && foc != g_sec_edit) return GetAncestor(foc, GA_ROOT);
    return NULL;
}

uint32_t bd_os_secret_sync(uint64_t ui_host, uint32_t req_id, float x, float y, float w, float h, uint32_t flags) {
    if (ui_host == 0u || req_id == 0u) {
        bd_sec_destroy();
        return 1u;
    }
    if (!(x == x) || !(y == y) || !(w == w) || !(h == h) || w < 8.0f || h < 8.0f) {
        return 1u;
    }
    HWND owner = bd_sec_find_owner();
    if (!owner || !IsWindow(owner)) return 0u;

    bool reveal = (flags & 1u) != 0u;
    bool disabled = (flags & 2u) != 0u;
    bool dark = (flags & 4u) != 0u;

    float sc = bd_sec_dpi_scale(owner);
    float pad_x = 6.0f;
    float fh = h - 4.0f;
    if (fh > 22.0f) fh = 22.0f;
    float fy = y + (h - fh) * 0.5f;
    float fw = w - pad_x * 2.0f;
    if (fw < 8.0f) fw = 8.0f;

    POINT pt;
    pt.x = (LONG)((x + pad_x) * sc + 0.5f);
    pt.y = (LONG)(fy * sc + 0.5f);
    ClientToScreen(owner, &pt);
    int pw = (int)(fw * sc + 0.5f);
    int ph = (int)(fh * sc + 0.5f);
    if (pw < 8) pw = 8;
    if (ph < 8) ph = 8;

    if (g_sec_req != req_id || !g_sec_popup || !IsWindow(g_sec_popup) || !g_sec_edit || !IsWindow(g_sec_edit)) {
        bd_sec_destroy();
        HINSTANCE inst = GetModuleHandleW(NULL);
        if (!g_sec_class_reg) {
            WNDCLASSEXW wc;
            ZeroMemory(&wc, sizeof(wc));
            wc.cbSize = sizeof(wc);
            wc.lpfnWndProc = bd_sec_popup_proc;
            wc.hInstance = inst;
            wc.hCursor = LoadCursorW(NULL, (LPCWSTR)IDC_IBEAM);
            wc.lpszClassName = BD_SEC_CLASS;
            if (!RegisterClassExW(&wc) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) return 0u;
            g_sec_class_reg = true;
        }
        g_sec_dark = dark;
        g_sec_reveal = reveal;
        g_sec_owner = owner;
        g_sec_popup = CreateWindowExW(
            WS_EX_TOOLWINDOW, BD_SEC_CLASS, L"", WS_POPUP,
            pt.x, pt.y, pw, ph, owner, NULL, inst, NULL
        );
        if (!g_sec_popup) { bd_sec_destroy(); return 0u; }
        DWORD estyle = WS_CHILD | WS_VISIBLE | ES_AUTOHSCROLL | (reveal ? 0u : ES_PASSWORD);
        g_sec_edit = CreateWindowExW(
            0, L"EDIT", L"", estyle,
            0, 0, pw, ph, g_sec_popup, NULL, inst, NULL
        );
        if (!g_sec_edit) { bd_sec_destroy(); return 0u; }
        g_sec_orig_edit_proc = (WNDPROC)SetWindowLongPtrW(g_sec_edit, GWLP_WNDPROC, (LONG_PTR)bd_sec_edit_proc);
        SendMessageW(g_sec_edit, EM_SETLIMITTEXT, 4096, 0);
        SendMessageW(g_sec_edit, EM_SETPASSWORDCHAR, reveal ? 0 : (WPARAM)0x2022, 0);
        SendMessageW(g_sec_edit, EM_SETCUEBANNER, FALSE, (LPARAM)L"Enter password");
        bd_sec_ensure_font((int)(13.0f * sc + 0.5f));
        EnableWindow(g_sec_edit, !disabled);
        g_sec_req = req_id;
        g_sec_last_rc.left = pt.x; g_sec_last_rc.top = pt.y;
        g_sec_last_rc.right = pt.x + pw; g_sec_last_rc.bottom = pt.y + ph;
        if (!IsIconic(owner) && IsWindowVisible(owner)) {
            ShowWindow(g_sec_popup, SW_SHOWNOACTIVATE);
            if (!disabled) SetFocus(g_sec_edit);
        }
    } else {
        if (g_sec_dark != dark) {
            g_sec_dark = dark;
            if (g_sec_bg_brush) { DeleteObject(g_sec_bg_brush); g_sec_bg_brush = NULL; }
            InvalidateRect(g_sec_popup, NULL, TRUE);
            InvalidateRect(g_sec_edit, NULL, TRUE);
        }
        if (g_sec_reveal != reveal) {
            g_sec_reveal = reveal;
            SendMessageW(g_sec_edit, EM_SETPASSWORDCHAR, reveal ? 0 : (WPARAM)0x2022, 0);
            InvalidateRect(g_sec_edit, NULL, TRUE);
        }
        bd_sec_ensure_font((int)(13.0f * sc + 0.5f));
        EnableWindow(g_sec_edit, !disabled);
        if (g_sec_last_rc.left != pt.x || g_sec_last_rc.top != pt.y ||
            g_sec_last_rc.right != pt.x + pw || g_sec_last_rc.bottom != pt.y + ph) {
            SetWindowPos(g_sec_popup, NULL, pt.x, pt.y, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE);
            SetWindowPos(g_sec_edit, NULL, 0, 0, pw, ph, SWP_NOZORDER | SWP_NOACTIVATE);
            g_sec_last_rc.left = pt.x; g_sec_last_rc.top = pt.y;
            g_sec_last_rc.right = pt.x + pw; g_sec_last_rc.bottom = pt.y + ph;
        }
        bool want_vis = !IsIconic(owner) && IsWindowVisible(owner);
        if (want_vis && !IsWindowVisible(g_sec_popup)) ShowWindow(g_sec_popup, SW_SHOWNOACTIVATE);
        else if (!want_vis && IsWindowVisible(g_sec_popup)) ShowWindow(g_sec_popup, SW_HIDE);
    }

    uint32_t out = 1u;
    if (GetWindowTextLengthW(g_sec_edit) > 0) out |= 2u;
    if (g_sec_submitted) { g_sec_submitted = false; out |= 4u; }
    if (g_sec_cancelled) { g_sec_cancelled = false; out |= 8u; }
    return out;
}

int32_t bd_os_secret_take(uint32_t req_id, uint8_t *out, size_t cap) {
    if (req_id == 0u || g_sec_req != req_id || !g_sec_edit || !IsWindow(g_sec_edit)) return -1;
    int wlen = GetWindowTextLengthW(g_sec_edit);
    if (wlen <= 0) {
        bd_sec_wipe_edit(g_sec_edit);
        return 0;
    }
    if (!out || cap == 0u || wlen > 4096) {
        bd_sec_wipe_edit(g_sec_edit);
        return -2;
    }
    size_t wcap = (size_t)wlen + 1u;
    wchar_t *wbuf = (wchar_t *)calloc(wcap, sizeof(wchar_t));
    if (!wbuf) {
        bd_sec_wipe_edit(g_sec_edit);
        return -1;
    }
    int got = GetWindowTextW(g_sec_edit, wbuf, (int)wcap);
    bd_sec_wipe_edit(g_sec_edit);
    if (got <= 0) {
        SecureZeroMemory(wbuf, wcap * sizeof(wchar_t));
        free(wbuf);
        return 0;
    }
    int need = WideCharToMultiByte(CP_UTF8, 0, wbuf, got, NULL, 0, NULL, NULL);
    if (need <= 0 || (size_t)need > cap) {
        SecureZeroMemory(wbuf, wcap * sizeof(wchar_t));
        free(wbuf);
        return (need > 0 && (size_t)need > cap) ? -2 : -1;
    }
    int wrote = WideCharToMultiByte(CP_UTF8, 0, wbuf, got, (char *)out, (int)cap, NULL, NULL);
    SecureZeroMemory(wbuf, wcap * sizeof(wchar_t));
    free(wbuf);
    if (wrote <= 0) {
        SecureZeroMemory(out, cap);
        return -1;
    }
    return (int32_t)wrote;
}
