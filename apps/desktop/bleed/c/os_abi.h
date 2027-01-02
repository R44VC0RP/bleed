#ifndef BD_OS_ABI_H
#define BD_OS_ABI_H
#include <stdint.h>
#include <stddef.h>

// All buffers are borrowed for one call only. One native panel at a time.
// kind: open = 0, folder = 1, save = 2. next_path: -1 pending, 0 end.
uint32_t bd_os_dialog(uint32_t kind, uint32_t multiple, const uint8_t *name, size_t n, const uint8_t *accept, size_t a);
int32_t bd_os_next_path(uint8_t *out, size_t cap);
// Pops the next OS-delivered file path (macOS Finder/open -a); 0 when empty or unsupported.
int32_t bd_os_next_open_path(uint8_t *out, size_t cap);
uint32_t bd_os_open_url(const uint8_t *url, size_t n);
uint32_t bd_os_clip_write(const uint8_t *text, size_t t, const uint8_t *html, size_t h,
                          const uint8_t *svg, size_t s, const uint8_t *png, size_t p);
// kind: plain text = 0, HTML = 1, SVG = 2, PNG = 3. Returns required byte count.
uint32_t bd_os_clip_read(uint32_t kind, uint8_t *out, size_t cap);
void bd_os_pump(void);
// Binds the active pkg/ui window handle so Linux clipboard calls use the focused
// Wayland/X11 surface (pass 0 before closing the window; no-op on macOS/Windows).
void bd_os_set_ui_host(uint64_t ui_host);
// macOS full-size-content titlebar double-click bridge (no-op on Windows/Linux).
// Pass ui_host == 0 to uninstall the monitor. Writes [x, y, bar_h] (top-left pt) and returns 1.
uint32_t bd_os_titlebar_poll(uint64_t ui_host, float *out, size_t cap);
// Performs the user's AppleActionOnDoubleClick window action (zoom, minimize, or none).
void bd_os_titlebar_action(uint64_t ui_host);
// Queries physical RAM (total, available) and current process RSS in bytes.
// Null output pointers are ignored; returns 1 when total RAM was read, 0 on error.
uint32_t bd_os_mem_info(uint64_t *total_out, uint64_t *avail_out, uint64_t *rss_out);
// Queries bytes available to the current user (and optional volume total) on the
// volume holding UTF-8 `path` (length `n`, max 32768, no embedded NUL).
// Null output pointers are ignored; returns 1 on success, 0 on error.
uint32_t bd_os_disk_free(const uint8_t *path, size_t n, uint64_t *free_out, uint64_t *total_out);
// macOS display-only NSMenu bridge (no-op returning 0 on Windows/Linux, which use
// an in-window menu bar). `json` is UTF-8 (max 1 MiB, no embedded NUL, max 32
// top-level menus, max depth 8, max 4096 total nodes): either `[TopMenu, ...]`
// or `{"menus":[TopMenu, ...], "claim_cmd_m": bool}`. Each node is `{"sep":true}`
// or `{"label":str, "id":u32?, "key":str?, "enabled":bool?, "checked":bool?,
// "mixed":bool?, "role":str?, "items":[...]?}`. Key equivalents are rendered for
// display only (never swallowed by menu_bar_perform_key); standard Edit items
// (Undo/Redo/Cut/Copy/Paste/Select All) stay active for native text responders,
// and Window Close/Minimize/Zoom remain bound (Minimize drops Cmd+M when claimed).
// Returns 1 when applied (or validated and queued to the main thread), 0 on error.
uint32_t bd_os_menu_set(const uint8_t *json, size_t n);
// Pops the next user-selected menu item command id (1..UINT32_MAX), or 0 when empty.
uint32_t bd_os_menu_next(void);
// Presents a native confirmation alert `Open <name> from Downloads?` for a verified
// handoff file (UTF-8 leaf name, max 255 bytes, no path separators or NUL; control
// and bidi-override code points are stripped before display).
// Returns 1 if confirmed, 0 if canceled, -1 if unavailable/unsupported (caller
// should fall back to an in-app confirmation dialog or cancel).
int32_t bd_os_confirm_handoff(const uint8_t *name, size_t n);
// Host-owned native secure password field overlaid at top-left window points (x, y, w, h).
// Pass req_id == 0 (or ui_host == 0) to clear and remove the field.
// flags: bit 0 = reveal (plain text), bit 1 = disabled, bit 2 = dark appearance.
// Returns bitmask: bit 0 = supported, bit 1 = has_input, bit 2 = submitted, bit 3 = cancelled.
// Typed characters never leave the host; call bd_os_secret_take to move UTF-8 bytes out once.
uint32_t bd_os_secret_sync(uint64_t ui_host, uint32_t req_id, float x, float y, float w, float h, uint32_t flags);
// Copies the UTF-8 password for req_id into out (up to cap bytes) and clears the native field.
// Returns byte count (>= 0), -1 if unavailable/mismatch, or -2 if longer than cap (still cleared).
int32_t bd_os_secret_take(uint32_t req_id, uint8_t *out, size_t cap);
#ifdef _WIN32
uint32_t bd_os_replace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n);
// Like bd_os_replace, but fails atomically with 2 if leaf already exists (1 = ok, 0 = error).
uint32_t bd_os_rename_noreplace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n);
uint32_t bd_os_make_private(uint64_t source);
#endif
#endif
