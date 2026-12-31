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
#ifdef _WIN32
uint32_t bd_os_replace(uint64_t root, uint64_t source, const uint8_t *leaf, size_t n);
uint32_t bd_os_make_private(uint64_t source);
#endif
#endif
